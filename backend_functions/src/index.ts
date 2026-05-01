/**
 * Firebase Cloud Functions — Voice Agent backend
 * 
 * Project designed for local evaluation using Firebase Emulators to maintain a modular backend-first architecture.
 *
 * Environment variable required (set in backend_functions/.env or Firebase secrets):
 *   GEMINI_API_KEY — your Google AI Studio / Gemini API key
 */

import { setGlobalOptions } from "firebase-functions";

// Load .env when running locally (emulator / shell).
// In production the variable must be set via firebase functions:secrets or .env.
import { config } from "dotenv";
config();

// All functions run in asia-south1 to match the client-side Functions instance.
setGlobalOptions({ region: "asia-south1", maxInstances: 10 });

// Export Cloud Functions
export { fetchAPIKey } from "./fetchAPIKey.js";
export { saveSession } from "./saveSession.js";
export { getLastSessionSummary } from "./getLastSessionSummary.js";
export { processTodos } from "./processTodos.js";
