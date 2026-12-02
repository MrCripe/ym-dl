//! What a lossless file really is, measured from the file itself.
//!
//! A FLAC header is a claim: 24 bits, 96 kHz, and a stream whose MD5 the encoder
//! computed. A claim can be wrong - a 16-bit master upscaled to 24, an MP3
//! decoded and re-encoded as FLAC, a truncated download that still opens. This
//! module checks the claim against the audio: it decodes every frame, recomputes
//! the STREAMINFO MD5, measures the real bit depth from the sample grid, finds
//! where the spectrum stops, counts clipped samples and reports the dynamic range.
//!
//! Everything runs on what the project already links: symphonia decodes, and the
//! MD5 and the spectrum are computed here. No external ffmpeg, no new dependency.

use anyhow::{bail, Context, Result};
use std::path::Path;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// Samples per spectrum window. 4096 at 44.1 kHz is about 93 ms: long enough for
/// a usable frequency resolution (10.8 Hz per bin), short enough to sit inside a
/// single note.
const WINDOW: usize = 4096;

/// The spectrum is read as far down as this below its loudest bin. A real
/// low-pass edge is a cliff, not a slope: everything above it sits 55 dB or more
/// under the music, so the last bin above the line is the edge.
const FLOOR_DB: f64 = 55.0;

/// How far the level must fall within a few hundred Hz for the fall to count as
/// a brickwall. A codec writes 40 dB and more; a musical fade does not reach
/// this within a quarter of a kilohertz.
const STEP_DB: f64 = 20.0;

/// What the analyzer concluded about one file.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QualityReport {
    /// ok, suspicious or broken.
    pub verdict: String,
    /// Why the verdict came out that way, in the words the sheet shows.
    pub reasons: Vec<String>,
    pub codec: String,
    pub sample_rate: u32,
    pub channels: u32,
    /// What the file claims in STREAMINFO.
    pub bits_per_sample: u32,
    /// What the samples can actually carry: a 16-bit master upscaled to 24 has
    /// sixteen, because every value is a multiple of 256.
    pub effective_bits: u32,
    pub duration_ms: u64,
    /// MD5 from STREAMINFO, empty when the container has no such field.
    pub md5_streaminfo: String,
    /// MD5 of the decoded audio in FLAC's canonical form.
    pub md5_computed: String,
    /// None when there is nothing to compare against.
    pub md5_ok: Option<bool>,
    pub peak_db: f64,
    pub rms_db: f64,
    /// Peak minus RMS: how much headroom the quiet parts have.
    pub dynamic_range_db: f64,
    pub clipping_samples: u64,
    pub clipping_percent: f64,
    /// Where the spectrum ends, in Hz. None when it reaches Nyquist.
    pub spectral_cutoff_hz: Option<f64>,
    pub analyzed_at: i64,
}

/// STREAMINFO, as the file states it.
#[derive(Debug, Clone, Default)]
struct StreamInfo {
    sample_rate: u32,
    channels: u32,
    bits_per_sample: u32,
    total_samples: u64,
    md5: [u8; 16],
}

/// Reads the STREAMINFO block of a native FLAC file.
///
/// Returns None for anything that is not a FLAC stream at the top level: a FLAC
/// inside an MP4 has no such header, and the analyzer then works from what the
/// decoder reports and skips the MD5 comparison.
fn streaminfo(bytes: &[u8]) -> Option<StreamInfo> {
    if bytes.len() < 8 || &bytes[0..4] != b"fLaC" {
        return None;
    }
    let mut offset = 4usize;
    loop {
        if offset + 4 > bytes.len() {
            return None;
        }
        let header = bytes[offset];
        let last = header & 0x80 != 0;
        let kind = header & 0x7f;
        let length = ((bytes[offset + 1] as usize) << 16)
            | ((bytes[offset + 2] as usize) << 8)
            | bytes[offset + 3] as usize;
        let start = offset + 4;
        if kind == 0 {
            // 34 bytes: block sizes, frame sizes, then one packed word holding
            // rate, channels, depth and sample count, then the MD5.
            if length < 34 || start + 34 > bytes.len() {
                return None;
            }
            let block = &bytes[start..start + 34];
            let packed = u64::from_be_bytes([
                block[10], block[11], block[12], block[13], block[14], block[15], block[16],
                block[17],
            ]);
            let mut md5 = [0u8; 16];
            md5.copy_from_slice(&block[18..34]);
            return Some(StreamInfo {
                sample_rate: (packed >> 44) as u32,
                channels: ((packed >> 41) & 0x7) as u32 + 1,
                bits_per_sample: ((packed >> 36) & 0x1f) as u32 + 1,
                total_samples: packed & 0xf_ffff_ffff,
                md5,
            });
        }
        if last {
            return None;
        }
        offset = start + length;
    }
}

/// Everything gathered in one pass over the decoded audio.
struct Stats {
    bits: u32,
    channels: usize,
    rate: u32,
    frames: u64,
    max_abs: u32,
    sum_sq: f64,
    clipped: u64,
    /// Greatest common divisor of every sample: its trailing zeros are the
    /// quantisation step the audio really has.
    gcd: u32,
    /// Sum of magnitude spectra, one entry per bin below Nyquist.
    spectrum: Vec<f64>,
    windows: u64,
    mono: Vec<f32>,
    /// Sum of squares and sample count of the one-second block in progress.
    block_sq: f64,
    block_samples: u64,
    /// RMS of every completed block, in sample units.
    blocks: Vec<f64>,
    /// Full scale for the declared depth, and the window table: both are the
    /// same for every sample of the file, and the loop visits tens of millions
    /// of them.
    full: f64,
    taper: Vec<f32>,
}

impl Stats {
    fn new(bits: u32, channels: usize, rate: u32) -> Self {
        Stats {
            bits: bits.max(1),
            channels: channels.max(1),
            rate,
            frames: 0,
            max_abs: 0,
            sum_sq: 0.0,
            clipped: 0,
            gcd: 0,
            spectrum: vec![0.0; WINDOW / 2],
            windows: 0,
            mono: Vec::with_capacity(WINDOW),
            block_sq: 0.0,
            block_samples: 0,
            blocks: Vec::new(),
            full: (1u64 << (bits.max(1) - 1)) as f64,
            taper: (0..WINDOW).map(window).collect(),
        }
    }

    /// Full scale for the declared depth: the largest value a sample can hold.
    fn full_scale(&self) -> f64 {
        self.full
    }

    fn push(&mut self, samples: &[i32]) {
        let channels = self.channels;
        for frame in samples.chunks_exact(channels) {
            self.frames += 1;
            // The loudest channel, not their sum: a wide stereo mix cancels its
            // own treble when the two sides are in antiphase, and the spectrum
            // then looks cut off where the music simply does not add up.
            let mut loudest = frame[0];
            for &sample in frame {
                let magnitude = sample.unsigned_abs();
                if magnitude > self.max_abs {
                    self.max_abs = magnitude;
                }
                if magnitude > loudest.unsigned_abs() {
                    loudest = sample;
                }
                self.sum_sq += (sample as f64) * (sample as f64);
                if magnitude as f64 >= self.full_scale() - 1.0 {
                    self.clipped += 1;
                }
                self.gcd = gcd(self.gcd, magnitude);
                self.block_sq += (sample as f64) * (sample as f64);
                self.block_samples += 1;
            }
            self.mono.push(loudest as f32);
            if self.mono.len() == WINDOW {
                self.window();
                self.mono.clear();
            }
            // One block per second: the spread of block loudness is the dynamic
            // range a listener hears, which the peak-to-RMS of a whole file
            // cannot show.
            if self.block_samples >= self.rate as u64 {
                let mean = self.block_sq / self.block_samples as f64;
                self.blocks.push(mean.sqrt());
                self.block_sq = 0.0;
                self.block_samples = 0;
            }
        }
    }

    /// Adds one window to the average. Every window is used: the average is what
    /// keeps a quiet intro or a silent gap from moving the cutoff, and an FFT per
    /// 93 ms costs far less than the decode that feeds it.
    fn window(&mut self) {
        let mut re: Vec<f32> = self
            .mono
            .iter()
            .zip(self.taper.iter())
            .map(|(value, taper)| value * taper)
            .collect();
        let mut im = vec![0f32; WINDOW];
        fft(&mut re, &mut im);
        for (bin, sum) in self.spectrum.iter_mut().enumerate() {
            *sum += (re[bin] * re[bin] + im[bin] * im[bin]).sqrt() as f64;
        }
        self.windows += 1;
    }

    /// Where the spectrum falls off a cliff, if it does.
    ///
    /// A lossy encoder writes a brickwall: the level is flat up to the edge and
    /// tens of dB down within a few hundred Hz above it. The step is what makes
    /// the reading trustworthy — a master whose treble simply fades out has no
    /// such step, and reporting that fade as a cutoff would call every quiet
    /// recording a transcode. The window is what keeps leakage from the loud low
    /// end from filling the step back in.
    fn cutoff(&self) -> Option<f64> {
        if self.windows == 0 || self.rate == 0 {
            return None;
        }
        let bins = self.spectrum.len();
        if bins < 64 {
            return None;
        }
        let level: Vec<f64> = self
            .spectrum
            .iter()
            .map(|sum| *sum / self.windows as f64)
            .collect();
        let peak = level.iter().cloned().fold(0.0, f64::max);
        if peak <= 0.0 {
            return None;
        }
        // A tonal signal has no edge to find: a sine leaves one loud bin and
        // everything else under the floor, which would read as a cutoff. Only a
        // signal with real content across the band can be judged this way.
        let loud = level.iter().filter(|value| **value >= peak * 0.01).count();
        if loud < 16 {
            return None;
        }
        let floor = peak * 10f64.powf(-FLOOR_DB / 20.0);
        // From the top down: the first bin that clears the floor is the edge. The
        // window keeps its sidelobes 90 dB down, so leakage from the loud low end
        // cannot stand in for content above the real cutoff.
        let bin = level.iter().rposition(|value| *value >= floor)?;
        let edge = (bin + 1) as f64 * self.rate as f64 / WINDOW as f64;
        // An edge this close to Nyquist is the band filling up, not a cutoff.
        if edge >= self.rate as f64 / 2.0 * 0.98 {
            return None;
        }
        // Confirm the step: 24 bins on either side are about 260 Hz at 44.1 kHz,
        // the width of a codec brickwall and far narrower than a musical fade.
        let span = 24usize;
        let below = mean_db(&level, bin.saturating_sub(span), bin);
        let above = mean_db(&level, bin + 1, (bin + 1 + span).min(level.len()));
        if below - above < STEP_DB {
            return None;
        }
        Some(edge)
    }

    /// How many low bits of every sample are always zero.
    fn wasted_bits(&self) -> u32 {
        if self.gcd == 0 {
            return 0;
        }
        self.gcd.trailing_zeros()
    }
}

/// Mean level of a slice of bins, in dB relative to 1. Zero bins mean a level so
/// far down that the answer is irrelevant: `-inf` keeps the subtraction honest.
fn mean_db(level: &[f64], from: usize, to: usize) -> f64 {
    if to <= from {
        return f64::NEG_INFINITY;
    }
    let sum: f64 = level[from..to].iter().sum();
    let mean = sum / (to - from) as f64;
    if mean <= 0.0 {
        f64::NEG_INFINITY
    } else {
        20.0 * mean.log10()
    }
}

/// Whether the computed digest agrees with the one in STREAMINFO.
///
/// None means the encoder did not compute one (an all-zero field), which is not
/// a mismatch: a file without a digest is unverifiable, not broken.
fn digest_state(expected: &str, computed: &str) -> Option<bool> {
    if expected.is_empty() || expected.bytes().all(|byte| byte == b'0') {
        return None;
    }
    Some(expected == computed)
}

/// The samples as FLAC hashes them: little-endian integers of the declared
/// width, interleaved. The i32 buffer symphonia hands back is left-aligned, so
/// the low bits are shifted out first.
fn canonical(samples: &[i32], bits: u32) -> Vec<u8> {
    let width = ((bits.clamp(1, 32) + 7) / 8) as usize;
    let shift = 32u32.saturating_sub(bits.min(32));
    let mut bytes = Vec::with_capacity(samples.len() * width);
    for &sample in samples {
        let raw = (sample >> shift).to_le_bytes();
        bytes.extend_from_slice(&raw[..width]);
    }
    bytes
}

fn gcd(a: u32, b: u32) -> u32 {
    if a == 0 {
        return b;
    }
    if b == 0 {
        return a;
    }
    let (mut a, mut b) = (a.max(b), a.min(b));
    while b != 0 {
        let next = a % b;
        a = b;
        b = next;
    }
    a
}

/// Four-term Blackman-Harris window.
///
/// Hann leaves its sidelobes only 31 dB down, and leakage from a loud bass note
/// then reads as content well above a brickwall edge. This window puts them 92 dB
/// down, so the edge a lossy encoder wrote stays a step instead of a slope.
fn window(index: usize) -> f32 {
    const A0: f32 = 0.35875;
    const A1: f32 = 0.48829;
    const A2: f32 = 0.14128;
    const A3: f32 = 0.01168;
    let phase = std::f32::consts::TAU * index as f32 / WINDOW as f32;
    A0 - A1 * phase.cos() + A2 * (2.0 * phase).cos() - A3 * (3.0 * phase).cos()
}

/// In-place iterative radix-2 FFT. Only the magnitude matters here, so the
/// transform is unnormalised and no inverse is provided.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2usize;
    while len <= n {
        let angle = -std::f32::consts::TAU / len as f32;
        let (wr, wi) = (angle.cos(), angle.sin());
        let half = len / 2;
        let mut start = 0usize;
        while start < n {
            let (mut cr, mut ci) = (1f32, 0f32);
            for k in 0..half {
                let (ur, ui) = (re[start + k], im[start + k]);
                let (xr, xi) = (re[start + k + half], im[start + k + half]);
                let vr = xr * cr - xi * ci;
                let vi = xr * ci + xi * cr;
                re[start + k] = ur + vr;
                im[start + k] = ui + vi;
                re[start + k + half] = ur - vr;
                im[start + k + half] = ui - vi;
                let next = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = next;
            }
            start += len;
        }
        len <<= 1;
    }
}

/// Turns the gathered numbers into the report the sheet shows.
fn judge(stats: &Stats, stream: Option<&StreamInfo>, codec: &str) -> QualityReport {
    let full = stats.full_scale();
    // A file with no signal has no peak to report: 0 dB would read as "loudest
    // possible", which is the opposite of silence.
    // A floor rather than -inf: JSON has no infinity, and a null there would
    // both break the sheet and make the cached answer unreadable.
    let peak = if stats.max_abs == 0 {
        -120.0
    } else {
        20.0 * (stats.max_abs as f64 / full).log10()
    };
    let mean_sq = if stats.frames == 0 || stats.channels == 0 {
        0.0
    } else {
        stats.sum_sq / (stats.frames as f64 * stats.channels as f64)
    };
    // Mean square is a power, so the ratio to full scale squared is what goes
    // into 10 log10; using the amplitude ratio here would halve every reading.
    // The floor follows the declared depth: 16 bits bottom out near -96 dB,
    // 24 bits near -144.
    let floor_db = -(6.02 * stats.bits as f64);
    let rms = if mean_sq <= 0.0 {
        floor_db
    } else {
        10.0 * (mean_sq / (full * full)).log10()
    };
    let wasted = stats.wasted_bits();
    let effective = stats.bits.saturating_sub(wasted);
    let cutoff = stats.cutoff();
    let nyquist = stats.rate as f64 / 2.0;

    let mut reasons = Vec::new();
    let mut broken = false;
    let mut suspicious = false;

    if stats.frames == 0 {
        reasons.push("ни одного декодированного сэмпла".into());
        broken = true;
    } else if stats.max_abs == 0 {
        // A stream of pure digital silence carries no music: the file may be
        // intact, but it is not a track.
        reasons.push("в файле тишина: нет ни одного ненулевого сэмпла".into());
        suspicious = true;
    }
    if let Some(stream) = stream {
        if stream.total_samples > 0 && stats.frames > 0 {
            let delta = stats.frames.abs_diff(stream.total_samples);
            // A gapless encoder pads the tail; anything past a second of frames
            // means the stream ended early or carries more than it claims.
            if delta > stats.rate as u64 {
                reasons.push(format!(
                    "заявлено {} сэмплов, декодировано {}",
                    stream.total_samples, stats.frames
                ));
                suspicious = true;
            }
        }
    }
    if wasted >= 8 {
        reasons.push(format!(
            "заявлено {} бит, реально {}: младшие {} бит всегда нули",
            stats.bits, effective, wasted
        ));
        suspicious = true;
    }
    // A confirmed brickwall below Nyquist is a lossy source, whatever the
    // numbers in the header say: a 320 kbit/s MP3 re-encoded as FLAC stops at
    // 19-20 kHz, and that is the case this check exists for.
    if let Some(hz) = cutoff {
        reasons.push(format!(
            "спектр обрывается ступенькой на {:.1} кГц при {:.1} кГц - похоже на сжатый источник",
            hz / 1000.0,
            nyquist / 1000.0
        ));
        suspicious = true;
    }
    let clipping = if stats.frames == 0 {
        0.0
    } else {
        stats.clipped as f64 * 100.0 / (stats.frames as f64 * stats.channels as f64)
    };
    if clipping > 0.05 {
        reasons.push(format!("клиппинг: {:.3}% сэмплов на полной шкале", clipping));
        suspicious = true;
    }
    // Dynamic range is the spread of one-second loudness, not peak minus RMS:
    // the latter is the crest factor of the whole file, which stays at 8-12 dB
    // even for a master squashed to nothing and therefore never fires.
    let dynamic_range = match (percentile(&stats.blocks, 0.95), percentile(&stats.blocks, 0.10)) {
        (Some(loud), Some(quiet)) if loud > 0.0 && quiet > 0.0 => 20.0 * (loud / quiet).log10(),
        _ => 0.0,
    };
    if stats.blocks.len() >= 3 && dynamic_range < 5.0 {
        reasons.push(format!(
            "динамический диапазон {:.1} дБ - материал пережат",
            dynamic_range
        ));
        suspicious = true;
    }

    let verdict = if broken {
        "broken"
    } else if suspicious {
        "suspicious"
    } else {
        "ok"
    };

    QualityReport {
        verdict: verdict.into(),
        reasons,
        codec: codec.into(),
        sample_rate: stats.rate,
        channels: stats.channels as u32,
        bits_per_sample: stats.bits,
        effective_bits: effective,
        duration_ms: if stats.rate == 0 {
            0
        } else {
            stats.frames * 1000 / stats.rate as u64
        },
        md5_streaminfo: stream.map(|info| hex(&info.md5)).unwrap_or_default(),
        md5_computed: String::new(),
        md5_ok: None,
        peak_db: round(peak),
        rms_db: round(rms),
        dynamic_range_db: round(dynamic_range),
        clipping_samples: stats.clipped,
        clipping_percent: round(clipping),
        spectral_cutoff_hz: cutoff.map(round),
        analyzed_at: now(),
    }
}

/// The value below which `share` of the samples lie, or None for an empty list.
fn percentile(values: &[f64], share: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|left, right| left.partial_cmp(right).unwrap_or(std::cmp::Ordering::Equal));
    let index = ((sorted.len() - 1) as f64 * share.clamp(0.0, 1.0)).round() as usize;
    sorted.get(index).copied()
}

fn round(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push_str(&format!("{byte:02x}"));
    }
    text
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|span| span.as_secs() as i64)
        .unwrap_or(0)
}

fn hint_for(path: &Path) -> Hint {
    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|ext| ext.to_str()) {
        hint.with_extension(extension);
    }
    hint
}

/// The first few kilobytes: enough for the magic and every metadata block a
/// normal encoder writes before the audio.
fn read_head(path: &Path) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut buffer = vec![0u8; 8192];
    let read = file.read(&mut buffer)?;
    buffer.truncate(read);
    Ok(buffer)
}

/// Measures one file end to end.
pub fn analyze(path: &Path) -> Result<QualityReport> {
    let head = read_head(path)?;
    let stream = streaminfo(&head);
    let file = std::fs::File::open(path)
        .with_context(|| format!("не удалось открыть {}", path.display()))?;
    let source = MediaSourceStream::new(Box::new(file), Default::default());
    let probed = symphonia::default::get_probe()
        .format(
            &hint_for(path),
            source,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .with_context(|| format!("формат не распознан: {}", path.display()))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|track| track.codec_params.codec != CODEC_TYPE_NULL)
        .context("в файле нет звуковой дорожки")?;
    let track_id = track.id;
    let params = track.codec_params.clone();
    let bits = params
        .bits_per_sample
        .or(stream.as_ref().map(|info| info.bits_per_sample))
        .unwrap_or(16);
    let rate = params
        .sample_rate
        .or(stream.as_ref().map(|info| info.sample_rate))
        .unwrap_or(0);
    let channels = params
        .channels
        .map(|channels| channels.count())
        .or(stream.as_ref().map(|info| info.channels as usize))
        .unwrap_or(2);
    let codec = symphonia::default::get_codecs()
        .get_codec(params.codec)
        .map(|descriptor| descriptor.short_name.to_string())
        .unwrap_or_default();
    if rate == 0 {
        bail!("частота дискретизации не читается");
    }

    let mut decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .context("декодер для этого формата не поддерживается")?;

    let mut stats = Stats::new(bits, channels, rate);
    // FLAC's STREAMINFO MD5 covers the samples as interleaved little-endian
    // integers of the declared width, so the digest is taken over the same bytes
    // the encoder hashed.
    let mut digest = Md5::new();
    let mut failed: Option<String> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(symphonia::core::errors::Error::IoError(ref error))
                if error.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break
            }
            Err(symphonia::core::errors::Error::ResetRequired) => break,
            Err(error) => {
                failed = Some(format!("{error}"));
                break;
            }
        };
        if packet.track_id() != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let mut buffer = SampleBuffer::<i32>::new(decoded.capacity() as u64, spec);
                buffer.copy_interleaved_ref(decoded);
                // The i32 buffer is left-aligned to full scale, so a 16-bit
                // sample arrives as its own value shifted up by 16 bits. Undoing
                // that shift is what makes the bit-depth grid and the FLAC digest
                // describe the samples as the encoder wrote them.
                // The digest is taken from the raw buffer, which `canonical`
                // shifts itself; the statistics want the shifted values.
                if stream.is_some() {
                    digest.update(&canonical(buffer.samples(), bits));
                }
                let shift = 32u32.saturating_sub(bits.min(32));
                let samples: Vec<i32> = buffer
                    .samples()
                    .iter()
                    .map(|sample| sample >> shift)
                    .collect();
                stats.push(&samples);
            }
            Err(symphonia::core::errors::Error::DecodeError(message)) => {
                failed = Some(message.to_string());
                break;
            }
            Err(error) => {
                failed = Some(format!("{error}"));
                break;
            }
        }
    }

    let mut report = judge(&stats, stream.as_ref(), &codec);
    if stream.is_some() {
        report.md5_computed = hex(&digest.finish());
        let expected = report.md5_streaminfo.clone();
        if let Some(ok) = digest_state(&expected, &report.md5_computed) {
            report.md5_ok = Some(ok);
            if !ok {
                report
                    .reasons
                    .push("MD5 из STREAMINFO не совпадает с декодированным аудио".into());
                report.verdict = "broken".into();
            }
        }
    }
    if let Some(message) = failed {
        report.reasons.push(format!("поток оборвался: {message}"));
        report.verdict = "broken".into();
    }
    Ok(report)
}

/// MD5, per RFC 1321.
///
/// Written out because the digest is the only proof FLAC's STREAMINFO offers that
/// the samples are the ones the encoder wrote, and the project has no MD5 crate.
/// sha2 cannot stand in: the format names MD5 explicitly.
struct Md5 {
    state: [u32; 4],
    length: u64,
    buffer: [u8; 64],
    buffered: usize,
}

const K: [u32; 64] = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
    0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
    0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
    0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
    0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
    0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
    0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
    0xeb86d391,
];

const S: [u32; 64] = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
    9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
    15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

impl Md5 {
    fn new() -> Self {
        Md5 {
            state: [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476],
            length: 0,
            buffer: [0; 64],
            buffered: 0,
        }
    }

    fn update(&mut self, mut data: &[u8]) {
        self.length += data.len() as u64;
        if self.buffered > 0 {
            let take = (64 - self.buffered).min(data.len());
            self.buffer[self.buffered..self.buffered + take].copy_from_slice(&data[..take]);
            self.buffered += take;
            data = &data[take..];
            if self.buffered == 64 {
                let block = self.buffer;
                self.block(&block);
                self.buffered = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            self.block(&block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buffer[..data.len()].copy_from_slice(data);
            self.buffered = data.len();
        }
    }

    fn block(&mut self, block: &[u8; 64]) {
        let mut words = [0u32; 16];
        for (index, word) in words.iter_mut().enumerate() {
            *word = u32::from_le_bytes([
                block[index * 4],
                block[index * 4 + 1],
                block[index * 4 + 2],
                block[index * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) =
            (self.state[0], self.state[1], self.state[2], self.state[3]);
        for index in 0..64 {
            let (f, g) = match index / 16 {
                0 => ((b & c) | (!b & d), index),
                1 => ((d & b) | (!d & c), (5 * index + 1) % 16),
                2 => (b ^ c ^ d, (3 * index + 5) % 16),
                _ => (c ^ (b | !d), (7 * index) % 16),
            };
            let rotated = a
                .wrapping_add(f)
                .wrapping_add(K[index])
                .wrapping_add(words[g])
                .rotate_left(S[index]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(rotated);
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
    }

    fn finish(mut self) -> [u8; 16] {
        let bits = self.length.wrapping_mul(8);
        self.update(&[0x80]);
        while self.buffered != 56 {
            self.update(&[0]);
        }
        self.update(&bits.to_le_bytes());
        let mut out = [0u8; 16];
        for (index, word) in self.state.iter().enumerate() {
            out[index * 4..index * 4 + 4].copy_from_slice(&word.to_le_bytes());
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn digest(data: &[u8]) -> String {
        let mut md5 = Md5::new();
        md5.update(data);
        hex(&md5.finish())
    }

    #[test]
    fn md5_matches_the_rfc_vectors() {
        assert_eq!(digest(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(digest(b"abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(digest(b"message digest"), "f96b697d7cb7938d525a2f31aaf161d0");
        // Longer than one block, so the buffering path is exercised too.
        assert_eq!(
            digest(
                b"12345678901234567890123456789012345678901234567890123456789012345678901234567890"
            ),
            "57edf4a22be3c955ac49da2e2107b67a"
        );
    }

    #[test]
    fn streaminfo_is_read_from_a_native_header() {
        let mut bytes = b"fLaC".to_vec();
        // A STREAMINFO block, not last, 34 bytes long.
        bytes.extend_from_slice(&[0x00, 0x00, 0x00, 34]);
        let mut block = vec![0u8; 34];
        // 44100 Hz, 2 channels, 16 bits, 441000 samples.
        let packed: u64 =
            (44100u64 << 44) | ((2u64 - 1) << 41) | ((16u64 - 1) << 36) | 441_000;
        block[10..18].copy_from_slice(&packed.to_be_bytes());
        block[18..34].copy_from_slice(&[0xab; 16]);
        bytes.extend_from_slice(&block);
        let info = streaminfo(&bytes).expect("the header must parse");
        assert_eq!(info.sample_rate, 44100);
        assert_eq!(info.channels, 2);
        assert_eq!(info.bits_per_sample, 16);
        assert_eq!(info.total_samples, 441_000);
        assert_eq!(info.md5[0], 0xab);
        // Anything that is not a FLAC stream has no STREAMINFO.
        assert!(streaminfo(b"not a flac file").is_none());
    }

    /// Builds a stereo signal from a per-sample generator, so a test can pose as
    /// a master, an upscale or a clipped file.
    fn stats_of(
        bits: u32,
        rate: u32,
        frames: u64,
        mut sample: impl FnMut(u64, usize) -> i32,
    ) -> Stats {
        let mut stats = Stats::new(bits, 2, rate);
        let mut block = Vec::with_capacity(4096 * 2);
        for index in 0..frames {
            // One call per frame: a generator that advances its own phase would
            // otherwise run at twice the sample rate and alias.
            let value = sample(index, 0);
            block.push(value);
            block.push(value);
            if block.len() >= 4096 * 2 {
                stats.push(&block);
                block.clear();
            }
        }
        if !block.is_empty() {
            stats.push(&block);
        }
        stats
    }

    #[test]
    fn a_full_band_master_is_ok_and_a_narrow_spectrum_is_not() {
        let rate = 44100u32;
        let frames = rate as u64 * 4;
        // Full band: white noise, which puts energy in every bin up to Nyquist.
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let wide = stats_of(16, rate, frames, |_, _| {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            // Signed 16-bit noise that never reaches full scale.
            ((seed >> 40) as i32 & 0xffff) - 0x8000 >> 1
        });
        let report = judge(&wide, None, "flac");
        assert_eq!(report.effective_bits, 16);
        assert!(
            report.spectral_cutoff_hz.is_none(),
            "full band must have no cutoff, got {:?}",
            report.spectral_cutoff_hz
        );

        // Broadband noise cut off at 6 kHz: an encoder writes a brickwall, so a
        // file upscaled from a lossy source has no energy above the edge at all.
        // Sixty-four partials spread over the band stand in for the noise.
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut partials: Vec<(f64, f64)> = (0..64)
            .map(|_| {
                seed = seed
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                let hz = 200.0 + (seed >> 40) as f64 % 5800.0;
                (hz, 0.0)
            })
            .collect();
        let narrow = stats_of(16, rate, frames, |_, _| {
            let mut value = 0.0;
            for (hz, phase) in partials.iter_mut() {
                *phase += std::f64::consts::TAU * *hz / rate as f64;
                value += phase.sin();
            }
            (value * 300.0).clamp(-32768.0, 32767.0) as i32
        });
        let report = judge(&narrow, None, "flac");
        let cutoff = report
            .spectral_cutoff_hz
            .expect("a band-limited signal has an edge");
        assert!(cutoff < 8000.0, "cutoff {cutoff} must sit under 8 kHz");
        assert_eq!(report.verdict, "suspicious");
    }

    #[test]
    fn an_upscaled_bit_depth_is_caught() {
        let rate = 44100u32;
        let frames = rate as u64;
        // A 16-bit master padded into 24 bits: every sample is a multiple of 256.
        let upscaled = stats_of(24, rate, frames, |index, _| {
            let phase = std::f64::consts::TAU * 440.0 * index as f64 / rate as f64;
            ((phase.sin() * 30000.0) as i32) << 8
        });
        let report = judge(&upscaled, None, "flac");
        assert_eq!(report.bits_per_sample, 24);
        assert_eq!(report.effective_bits, 16);
        assert_eq!(report.verdict, "suspicious");
        assert!(report
            .reasons
            .iter()
            .any(|reason| reason.contains("реально 16")));
    }

    #[test]
    fn clipping_and_dynamic_range_are_measured() {
        let rate = 44100u32;
        // Long enough that the dynamic-range check applies: it skips anything
        // shorter than a second, where peak and RMS have not settled.
        let frames = rate as u64 * 3;
        let clipped = stats_of(16, rate, frames, |index, _| {
            let phase = std::f64::consts::TAU * 440.0 * index as f64 / rate as f64;
            // Ten times over full scale: every peak is pinned to the rail.
            (phase.sin() * 10.0 * 32767.0).clamp(-32768.0, 32767.0) as i32
        });
        let report = judge(&clipped, None, "flac");
        assert!(report.clipping_samples > 0);
        assert!(report.clipping_percent > 0.05);
        assert_eq!(report.verdict, "suspicious");

        // A square wave is the flattest thing there is: peak equals RMS.
        let flat = stats_of(16, rate, frames, |index, _| {
            if (index / 100) % 2 == 0 {
                20000
            } else {
                -20000
            }
        });
        let report = judge(&flat, None, "flac");
        assert!(
            report.dynamic_range_db < 1.0,
            "range {}",
            report.dynamic_range_db
        );
        assert_eq!(report.verdict, "suspicious");
    }

    /// The fixture is a real FLAC written by a real encoder, so it carries a
    /// STREAMINFO MD5. Recomputing it is the only end-to-end proof that the
    /// decode, the sample width and the digest all line up.
    #[test]
    fn a_real_flac_file_checks_its_own_md5() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("reference-flac-stream.flac");
        let report = analyze(&path).expect("the fixture must analyze");
        assert!(report.sample_rate > 0, "sample rate was not read");
        assert!(!report.md5_streaminfo.is_empty(), "no STREAMINFO digest");
        assert_eq!(
            report.md5_ok,
            Some(true),
            "computed {} against {}: {:?}",
            report.md5_computed,
            report.md5_streaminfo,
            report.reasons
        );
        assert_eq!(report.verdict, "ok", "{:?}", report.reasons);
        assert!(report.duration_ms > 0);
    }

    /// 24-bit Hi-Res is the case the analyzer exists for, and the fixture is
    /// mono 16-bit: without this the shift and the three-byte truncation would be
    /// covered by nothing.
    #[test]
    fn canonical_bytes_follow_the_declared_width() {
        // What symphonia hands back for a 24-bit file: the sample shifted up by
        // eight bits, because the i32 buffer is left-aligned.
        let samples = [(0x0000_0102i32) << 8, (-0x0000_0102i32) << 8];
        assert_eq!(
            canonical(&samples, 24),
            vec![0x02, 0x01, 0x00, 0xfe, 0xfe, 0xff],
            "24 bits must hash as three little-endian bytes per sample"
        );
        let sixteen = [0x1234i32 << 16, (-2i32) << 16];
        assert_eq!(canonical(&sixteen, 16), vec![0x34, 0x12, 0xfe, 0xff]);
    }

    /// A brickwall at 19 kHz is what a 320 kbit/s source looks like once it has
    /// been re-encoded as FLAC. The old "last loud bin" rule read this as a
    /// master, because 19 kHz is 0.86 of Nyquist.
    #[test]
    fn a_brickwall_near_the_top_is_still_a_brickwall() {
        let rate = 44100u32;
        let frames = rate as u64 * 4;
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        // Partials spread over 200 Hz - 19 kHz, nothing above.
        let mut partials: Vec<(f64, f64)> = (0..96)
            .map(|_| {
                seed = seed
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                (200.0 + (seed >> 40) as f64 % 18_800.0, 0.0)
            })
            .collect();
        let stats = stats_of(16, rate, frames, |_, _| {
            let mut value = 0.0;
            for (hz, phase) in partials.iter_mut() {
                *phase += std::f64::consts::TAU * *hz / rate as f64;
                value += phase.sin();
            }
            (value * 300.0).clamp(-32768.0, 32767.0) as i32
        });
        let report = judge(&stats, None, "flac");
        let cutoff = report
            .spectral_cutoff_hz
            .expect("a brickwall near Nyquist must still be reported");
        assert!(
            (17_000.0..21_000.0).contains(&cutoff),
            "cutoff {cutoff} must sit near 19 kHz"
        );
        assert_eq!(report.verdict, "suspicious");
    }

    /// A digest that does not match is the one finding that makes a file broken
    /// outright, so the comparison itself has to be pinned: nothing else in the
    /// suite produces a mismatch.
    #[test]
    fn a_digest_is_compared_and_a_missing_one_is_not_a_mismatch() {
        assert_eq!(digest_state("abab", "abab"), Some(true));
        assert_eq!(digest_state("abab", "abcd"), Some(false));
        // An all-zero STREAMINFO digest means the encoder did not compute one:
        // the file is unverifiable, not damaged.
        assert_eq!(digest_state(&"0".repeat(32), "abcd"), None);
        assert_eq!(digest_state("", "abcd"), None);
    }
    #[test]
    fn an_empty_stream_is_broken_rather_than_ok() {
        let stats = Stats::new(16, 2, 44100);
        let report = judge(&stats, None, "flac");
        assert_eq!(report.verdict, "broken");
        assert_eq!(report.md5_ok, None);
    }
}