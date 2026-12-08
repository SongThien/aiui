export function nextAlarmRunAt(alarm) {
  const startAt = alarm.startAt || alarm.createdAt || 0;
  const lastRun = alarm.lastRun || 0;
  return lastRun && lastRun >= startAt ? lastRun + alarm.everyMs : startAt;
}
