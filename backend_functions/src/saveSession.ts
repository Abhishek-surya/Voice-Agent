import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { FieldValue } from "firebase-admin/firestore";
import { requireAuth } from "./requireAuth.js";
import { db } from "./config.js";

interface SaveSessionPayload {
  timestamp: number;
  messages: Array<{
    id: string;
    role: "user" | "assistant";
    text: string;
    timestamp: string; // ISO string
  }>;
}

export const saveSession = onCall(async (request) => {
  try {
    logger.info("saveSession invoked. Checking auth and payload...");
    const email = requireAuth(request as any);
    const data = request.data as SaveSessionPayload;

    logger.info(`saveSession data received for ${email}: ${data?.messages?.length} messages`);

    if (!data?.messages || !Array.isArray(data.messages) || data.messages.length === 0) {
      throw new HttpsError("invalid-argument", "messages array is required and must not be empty.");
    }

    const timestamp = data.timestamp ?? Date.now();

    // 1. Persist the raw session.
    const sessionsRef = db.collection("conversations").doc(email).collection("sessions");
    const sessionDoc = await sessionsRef.add({
      timestamp,
      messages: data.messages,
      createdAt: FieldValue.serverTimestamp(),
    });
    const sessionId = sessionDoc.id;
    logger.info(`Session saved: ${sessionId} (${data.messages.length} messages) for ${email}`);

    // 2. Generate a summary with Gemini (non-blocking — we return sessionId immediately).
    generateAndStoreSummary(email, sessionId, data.messages).catch((err) =>
      logger.error("Summary generation failed", err)
    );

    return { sessionId };
  } catch (error) {
    logger.error("Error inside saveSession:", error);
    if (error instanceof HttpsError) {
      throw error;
    }
    throw new HttpsError("internal", "An internal error occurred during saveSession.");
  }
});

async function generateAndStoreSummary(
  email: string,
  sessionId: string,
  messages: SaveSessionPayload["messages"]
): Promise<void> {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      logger.warn("GEMINI_API_KEY not set — skipping summary generation.");
      return;
    }

    // Build a plain-text transcript for the summarisation prompt.
    const transcript = messages
      .map((m) => `${m.role === "user" ? "User" : "Agent"}: ${m.text}`)
      .join("\n");

    const prompt =
      "You are a memory assistant for a daily journal voice agent. " +
      "Read the conversation transcript below and write ONE concise sentence " +
      "(≤ 40 words) that captures the single most important thing the user " +
      "shared today — something the agent should remember for the next session.\n\n" +
      `Transcript:\n${transcript}\n\nMemory sentence:`;

    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${apiKey}`;

    const body = {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 80, temperature: 0.4 },
    };

    if (typeof fetch === "undefined") {
       throw new Error("Global 'fetch' is not available in this Node.js version. Please use Node 18+.");
    }

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Gemini summarisation request failed (${response.status}): ${text}`);
    }

    const json = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };

    const summary = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
    if (!summary) {
      logger.warn("Gemini returned an empty summary — skipping write.");
      return;
    }

    await db
      .collection("conversations")
      .doc(email)
      .collection("sessions")
      .doc(sessionId)
      .update({ summary });

    logger.info(`Summary written for session ${sessionId}: "${summary.slice(0, 80)}…"`);
  } catch (err) {
    logger.error(`generateAndStoreSummary encountered a fatal error:`, err);
  }
}
