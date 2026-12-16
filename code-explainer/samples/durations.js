function parseDuration(text) {
  const match = text.match(/^(\d+)h\s*(\d+)?m?$/);
  const hours = parseInt(match[1]);
  const minutes = match[2] ? parseInt(match[2]) : 0;
  return hours * 60 + minutes;
}

function formatMinutes(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${h}h ${m.toString().padStart(2, "0")}m`;
}

function averagePace(distanceKm, minutes) {
  return (minutes / distanceKm).toFixed(2) + " min/km";
}
