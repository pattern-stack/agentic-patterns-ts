/**
 * Confidence — ours, one formula per answer shape, over the raw probabilities.
 *
 * A provider's own confidence field is dropped: providers compute it
 * differently (one reports p_max, another a rescaled margin), so the same word
 * would mean different things. Every adapter calls these functions and never
 * overrides them. Each is 0 when the answer is no better than chance and 1 when
 * it is certain.
 */

/**
 * A choice among n options: (p_max − 1/n) / (1 − 1/n), floored at 0.
 * 0 when the top option is no likelier than a uniform guess; 1 when it has all the mass.
 */
export function choiceConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length;
  if (n < 2) return 1;
  const max = Math.max(...probabilities);
  const chance = 1 / n;
  return clamp01((max - chance) / (1 - chance));
}

/** Yes/no, the two-option choice: |2p − 1|, with p the probability of yes. */
export function yesNoConfidence(p: number): number {
  return choiceConfidence([p, 1 - p]);
}

/**
 * A score over ordered levels: max(0, 1 − Σ p_i·|i − m| / MAD_unif).
 *
 * `m` is the most likely level (ties go to the lowest), and MAD_unif =
 * (1/n)·Σ|i − (n−1)/2| is the mean absolute deviation of a uniform spread from
 * the scale's middle. So the mass sitting far from the most likely level lowers
 * confidence in proportion to how far it is, and a spread as wide as a uniform
 * one scores 0.
 */
export function scoreConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length;
  if (n < 2) return 1;
  const m = argmax(probabilities);
  const spread = probabilities.reduce((sum, p, i) => sum + p * Math.abs(i - m), 0);
  const middle = (n - 1) / 2;
  let madUniform = 0;
  for (let i = 0; i < n; i++) madUniform += Math.abs(i - middle);
  madUniform /= n;
  return clamp01(1 - spread / madUniform);
}

/** The index of the largest value; ties go to the first. */
export function argmax(values: readonly number[]): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i;
  return best;
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
