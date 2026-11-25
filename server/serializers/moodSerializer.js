import { MOOD_LABELS, SLEEP_LABELS } from '../models/constants.js';

// The one place derived mood data is added: the schema stores only the facts.
// Accepts a lean object or a Mongoose document.
export const serializeMood = (entry) => {
  const data =
    typeof entry.toObject === 'function' ? entry.toObject() : { ...entry };

  return {
    ...data,
    moodLabel: MOOD_LABELS[String(data.mood)],
    sleepLabel: SLEEP_LABELS[String(data.sleepHours)],
  };
};
