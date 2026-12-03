/// Live energy of what is playing, for the backdrop that moves with the music.
///
/// The numbers live outside React on purpose: they change sixty times a second,
/// and a store write per frame would re-render the whole player. The view reads
/// them in its own animation frame and turns them into CSS variables.

export type BeatLevels = {
  /// Bass energy, 0..1: what a kick drum moves.
  bass: number;
  /// Mids, 0..1: voices and most instruments.
  mid: number;
  /// Treble, 0..1: hats and cymbals.
  high: number;
  /// A short pulse fired when the bass jumps above its own recent average.
  kick: number;
};

export const levels: BeatLevels = { bass: 0, mid: 0, high: 0, kick: 0 };

let context: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let element: HTMLAudioElement | null = null;
/// The element already wired into the graph. `createMediaElementSource` refuses
/// a second node for the same element, and the player builds a fresh element
/// whenever playback stops, so the pairing has to be remembered.
let wired: HTMLAudioElement | null = null;
/// The nodes of the element that is currently wired, so they can be released
/// when the player builds a new element.
let live: { source: MediaElementAudioSourceNode; node: AnalyserNode } | null = null;
let data: Uint8Array<ArrayBuffer> | null = null;
let average = 0;

/// Starts analysing `audio`. Returns the detach function.
///
/// A `MediaElementAudioSourceNode` can only be created once per element and it
/// reroutes the sound through the graph, so the node is connected to the
/// destination as well: forgetting that would turn playback silent.
export function attach(audio: HTMLAudioElement): () => void {
  element = audio;
  if (wired === audio) return () => undefined;
  // The previous element is gone once a new one arrives, so its nodes are
  // released here and not on unmount: disconnecting the element that is still
  // playing cuts the sound off, and a second `createMediaElementSource` for the
  // same element throws, leaving playback silent for good.
  if (live) {
    live.source.disconnect();
    live.node.disconnect();
    live = null;
  }
  let source: MediaElementAudioSourceNode | null = null;
  let node: AnalyserNode | null = null;
  try {
    context = context ?? new AudioContext();
    // A context created before any user gesture starts suspended, and a suspended
    // graph is silence: the sound only moves through it. Resuming here means the
    // first click on play is enough, without waiting for the full-screen player
    // to open and run its animation frame.
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    // A fresh node per element: the previous one stays connected to its own
    // element, which is gone once the player unmounts.
    source = context.createMediaElementSource(audio);
    node = context.createAnalyser();
    analyser = node;
    // 1024 bins over 22 kHz: fine enough that bass, mids and treble are
    // separate, coarse enough to run at 60 frames a second.
    node.fftSize = 1024;
    node.smoothingTimeConstant = 0.72;
    source.connect(node);
    // The sound has to reach the speakers: a source node connected only to the
    // analyser plays nothing at all.
    node.connect(context.destination);
    data = new Uint8Array(node.frequencyBinCount);
    wired = audio;
    live = { source, node };
  } catch {
    // A webview that refuses Web Audio is not a reason to lose playback: the
    // page keeps its cover, just without the pulse.
    analyser = null;
  }
  // The graph stays connected for as long as the element lives: a track change
  // re-runs the effect, and disconnecting here silenced the next track.
  return () => {
    element = null;
  };
}

/// Samples the analyser and updates `levels`. Called from an animation frame.
export function sample(): void {
  if (!analyser || !data || !element) return;
  if (context && context.state === "suspended") void context.resume().catch(() => undefined);
  if (element.paused) {
    // A paused track keeps its last reading, dimmed: the backdrop settles instead
    // of freezing mid-pulse.
    levels.bass *= 0.9;
    levels.mid *= 0.9;
    levels.high *= 0.9;
    levels.kick *= 0.85;
    return;
  }
  const bins = data.length;
  analyser.getByteFrequencyData(data);
  // The block above returns early without an analyser, so the buffer is there;
  // the copy is what tells the type checker so.
  const values = data;
  const part = (from: number, to: number) => {
    let sum = 0;
    for (let index = from; index < to; index += 1) sum += values[index];
    return sum / Math.max(1, to - from) / 255;
  };
  const bass = part(1, Math.max(2, Math.round(bins * 0.06)));
  const mid = part(Math.round(bins * 0.06), Math.round(bins * 0.35));
  const high = part(Math.round(bins * 0.35), Math.round(bins * 0.8));
  levels.bass = bass;
  levels.mid = mid;
  levels.high = high;
  // The kick is the bass rising above its own recent average: that is what a
  // beat looks like in a spectrum, and it costs nothing compared to a real
  // onset detector.
  average = average * 0.92 + bass * 0.08;
  if (bass > average * 1.22 && bass > 0.12) {
    levels.kick = Math.min(1, levels.kick + 0.7);
  } else {
    levels.kick *= 0.86;
  }
}
