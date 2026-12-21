// Both durations must use the same unit. Zero sorts inactive people last.
export function averageParallelism(sessionTime, activeTime) {
  return activeTime > 0 ? sessionTime / activeTime : 0;
}

export function formatParallelism(value) {
  return value ? `${value.toFixed(1)}×` : "No activity";
}
