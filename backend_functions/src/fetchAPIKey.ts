import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireAuth } from "./requireAuth.js";

export const fetchAPIKey = onCall(async (request) => {
  requireAuth(request as any);

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    logger.error("GEMINI_API_KEY environment variable is not set.");
    throw new HttpsError("internal", "API key not configured on the server.");
  }

  logger.info("fetchAPIKey called — key returned successfully.");
  return { apiKey };
});
