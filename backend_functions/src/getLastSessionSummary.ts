import { onCall } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireAuth } from "./requireAuth.js";
import { db } from "./config.js";

export const getLastSessionSummary = onCall(async (request) => {
  const email = requireAuth(request as any);

  const sessionsRef = db.collection("conversations").doc(email).collection("sessions");
  const snap = await sessionsRef
    .orderBy("timestamp", "desc")
    .limit(5) // check up to 5 recent sessions in case latest has no summary yet
    .get();

  if (snap.empty) {
    logger.info(`getLastSessionSummary: no sessions found for ${email}`);
    return { summary: null };
  }

  // Find the most recent session that already has a summary.
  let summary: string | null = null;
  for (const docSnap of snap.docs) {
    const s = docSnap.data().summary as string | undefined;
    if (s && s.trim()) {
      summary = s.trim();
      logger.info(
        `getLastSessionSummary: found summary in session ${docSnap.id} — "${summary.slice(0, 80)}…"`
      );
      break;
    }
  }

  if (!summary) {
    logger.info(`getLastSessionSummary: recent sessions have no summary yet for ${email}`);
  }

  return { summary };
});
