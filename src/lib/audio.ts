/// Plays a decoded track through Web Audio.
///
/// The player used to own an audio element. A media element routed through Web
/// Audio - the beat backdrop needs the graph - is fed by WebKit's own media
/// pipeline, and that feed stops a few megabytes into a lossless track: flacdec
/// aborts, the element reports the end of the track, and the player moves on.
/// A decoded buffer has no stream to cut, no buffer window and no source to time
/// out; it also keeps the backdrop, which is why the graph stays.

export type EngineEvents = {
  /// The playhead moved, in seconds.
  onProgress: (seconds: number) => void;
  /// The track is decoded and this is how long it is.
  onDuration: (seconds: number) => void;
  /// The track reached its end by itself.
  onEnded: () => void;
  /// Nothing plays: the message says what failed.
  onError: (message: string) => void;
};

const quiet: EngineEvents = {
  onProgress: () => undefined,
  onDuration: () => undefined,
  onEnded: () => undefined,
  onError: () => undefined,
};

/// How close to the end counts as the end of a track, in seconds.
const EDGE = 0.05;

export class AudioEngine {
  /// The analyser the beat backdrop samples; the sound runs through it. Null
  /// only when the webview refused Web Audio, which the bar reports as a
  /// playback error instead of losing its whole interface.
  readonly analyser: AnalyserNode | null;
  events: EngineEvents = quiet;
  private readonly context: AudioContext | null;
  private readonly gain: GainNode | null;
  private readonly unavailable: string;
  private buffer: AudioBuffer | null = null;
  private source: AudioBufferSourceNode | null = null;
  /// Where the current source started, in seconds into the buffer.
  private offset = 0;
  /// Context time the current source started at; the position is the difference.
  private startedAt = 0;
  private running = false;
  private ticker: number | null = null;
  /// Bumped by every load and every stop: a decode that finishes after the
  /// track was dropped must not install its buffer or report its failure.
  private generation = 0;

  constructor() {
    let context: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let gain: GainNode | null = null;
    let unavailable = "";
    // Construction happens while the bar renders, so a webview without Web
    // Audio must leave an engine that reports the problem, not an exception
    // that takes the screen down with it.
    try {
      context = new AudioContext();
      analyser = context.createAnalyser();
      // 1024 bins over 22 kHz: fine enough that bass, mids and treble are
      // separate, coarse enough to read sixty times a second.
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.72;
      gain = context.createGain();
      analyser.connect(gain);
      gain.connect(context.destination);
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      unavailable = "Web Audio недоступен: " + detail;
      context = null;
      analyser = null;
      gain = null;
    }
    this.context = context;
    this.analyser = analyser;
    this.gain = gain;
    this.unavailable = unavailable;
  }

  get duration(): number {
    return this.buffer?.duration ?? 0;
  }

  get position(): number {
    if (!this.running || !this.context) return this.offset;
    const elapsed = this.context.currentTime - this.startedAt;
    // The clock can pass the end of the buffer just before the end event lands.
    return Math.min(this.offset + Math.max(0, elapsed), this.duration);
  }

  set volume(level: number) {
    if (!this.gain) return;
    this.gain.gain.value = Math.min(Math.max(level, 0), 1);
  }

  /// Decodes one track. The bytes are consumed by the decoder and must not be
  /// used again afterwards. Returns whether the track is ready to play.
  async load(bytes: ArrayBuffer): Promise<boolean> {
    const context = this.context;
    if (!context) {
      this.events.onError(this.unavailable);
      return false;
    }
    const generation = ++this.generation;
    this.stopSource();
    this.buffer = null;
    this.offset = 0;
    this.running = false;
    this.stopTicker();
    this.events.onProgress(0);
    this.events.onDuration(0);
    // A context created before any gesture starts suspended, and a suspended
    // graph is silence: the click on the row is the gesture that resumes it.
    if (context.state === "suspended") {
      await context.resume().catch(() => undefined);
    }
    let decoded: AudioBuffer;
    try {
      decoded = await context.decodeAudioData(bytes);
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      // A track that was replaced meanwhile must not report its own failure
      // over the one that is playing now.
      if (generation === this.generation) {
        this.events.onError("не удалось декодировать файл: " + detail);
      }
      return false;
    }
    // Another track was picked while this one was decoding.
    if (generation !== this.generation) return false;
    this.buffer = decoded;
    this.events.onDuration(decoded.duration);
    return true;
  }

  /// Starts or resumes the track. Synchronous on purpose: two callers racing
  /// here would start the same buffer twice and play it twice.
  play(): void {
    const context = this.context;
    const analyser = this.analyser;
    if (!context || !analyser || !this.buffer || this.running) return;
    // A suspended context is silence; resuming it is asynchronous and does not
    // need to hold the source back, so the sound starts with the graph.
    void context.resume().catch(() => undefined);
    // A track that reached its end starts over; one paused near it resumes
    // where it stopped. Starting exactly at the end has no buffer to give.
    const used = this.offset >= this.duration - EDGE ? 0 : this.offset;
    const from = Math.min(Math.max(used, 0), Math.max(0, this.duration - EDGE));
    const source = context.createBufferSource();
    source.buffer = this.buffer;
    source.connect(analyser);
    source.onended = () => {
      // Stopping the source fires this event too: only the source that is still
      // the current one reached the end of the track.
      if (this.source !== source) return;
      this.source = null;
      this.running = false;
      this.stopTicker();
      const length = this.duration;
      // The playhead stays at the end, so stepping back from here does what it
      // says instead of jumping to the start of the track.
      this.offset = length;
      this.events.onProgress(length);
      this.events.onEnded();
    };
    this.startedAt = context.currentTime;
    this.offset = from;
    try {
      source.start(0, from);
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      source.disconnect();
      this.events.onError("не удалось начать воспроизведение: " + detail);
      return;
    }
    this.source = source;
    this.running = true;
    this.startTicker();
  }

  pause(): void {
    if (!this.running) return;
    this.offset = this.position;
    this.stopSource();
    this.running = false;
    this.stopTicker();
    this.events.onProgress(this.offset);
  }

  /// Moves the playhead; a playing track keeps playing from there.
  seek(seconds: number): void {
    const target = Math.min(Math.max(seconds, 0), this.duration);
    const wasRunning = this.running;
    this.stopSource();
    this.running = false;
    this.stopTicker();
    this.offset = target;
    this.events.onProgress(target);
    if (wasRunning) this.play();
  }

  /// Drops the track: no sound, no playhead, nothing to resume.
  stop(): void {
    this.generation += 1;
    this.stopSource();
    this.running = false;
    this.offset = 0;
    this.buffer = null;
    this.stopTicker();
  }

  private stopSource(): void {
    const source = this.source;
    this.source = null;
    if (!source) return;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Already stopped: nothing left to do.
    }
    source.disconnect();
  }

  private startTicker(): void {
    this.stopTicker();
    // Four updates a second is what the bar drew for a media element's own time
    // update, and it is enough for a clock and a seek bar.
    this.ticker = window.setInterval(() => this.events.onProgress(this.position), 250);
  }

  private stopTicker(): void {
    if (this.ticker === null) return;
    window.clearInterval(this.ticker);
    this.ticker = null;
  }
}

/// One engine for the whole session: the bar outlives the tracks, and a webview
/// allows only a handful of audio contexts.
let shared: AudioEngine | null = null;

export function audioEngine(): AudioEngine {
  shared = shared ?? new AudioEngine();
  return shared;
}
