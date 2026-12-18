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

let analyser: AnalyserNode | null = null;
let data: Uint8Array<ArrayBuffer> | null = null;
let average = 0;
let running = false;

/// Reads from the analyser the player already runs its sound through. The graph
/// belongs to the player: attaching here only takes a reference, so a track
/// change cannot silence anything and a second call for the same node is free.
/// A player without Web Audio has no analyser, and the backdrop stays still.
export function attach(node: AnalyserNode | null): () => void {
  if (!node) return () => undefined;
  analyser = node;
  data = new Uint8Array(node.frequencyBinCount);
  return () => {
    if (analyser === node) analyser = null;
  };
}

/// Whether sound is moving: a paused track settles instead of freezing mid-pulse.
export function setRunning(value: boolean): void {
  running = value;
}

/// Samples the analyser and updates `levels`. Called from an animation frame.
export function sample(): void {
  if (!analyser || !data) return;
  if (!running) {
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
