import path from "node:path";
import { createDailyReportArchive, isReportDate } from "../src/server/daily-reports.js";
import { claimDailyDigest, getDailyDigest } from "../src/server/daily-digest.js";

const [command, directory, date] = process.argv.slice(2);
if (!["check", "claim", "ack", "release"].includes(command) || !directory || !path.isAbsolute(directory) ||
    (date !== undefined && !isReportDate(date)) ||
    (["ack", "release"].includes(command) && !date)) {
  throw new Error("Usage: daily-agent-digest.mjs check|claim|ack|release /absolute/archive [UTC date]");
}

const archive = createDailyReportArchive(directory, "bonaparte-mirror");
if (command === "claim") {
  console.log(JSON.stringify(await claimDailyDigest(archive, { date })));
} else if (command === "release") {
  await archive.releaseAlert(date);
  console.log(JSON.stringify({ status: "released", date }));
} else {
  const digest = await getDailyDigest(archive, { date });
  if (command === "ack" && digest.status === "ready") {
    await archive.markAlerted(date);
    await archive.releaseAlert(date);
    console.log(JSON.stringify({ status: "acknowledged", date }));
  } else {
    console.log(JSON.stringify(digest));
  }
}
