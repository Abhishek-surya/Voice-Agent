import { onDocumentCreated } from "firebase-functions/v2/firestore";
import * as logger from "firebase-functions/logger";
import { db } from "./config.js";

import { FieldValue } from "firebase-admin/firestore";

export const processTodos = onDocumentCreated(
  "conversations/{email}/sessions/{sessionId}",
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) {
      logger.info("No data associated with the event");
      return;
    }
    const data = snapshot.data();
    const email = event.params.email;

    const messages = data.messages || [];
    if (messages.length === 0) return;

    const transcript = messages
      .filter((m: any) => m.role === "user")
      .map((m: any) => m.text)
      .join("\n");

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      logger.warn("GEMINI_API_KEY not set — skipping processTodos generation.");
      return;
    }

    const prompt =
      "You are a helpful assistant analyzing a journal transcript. " +
      "Identify any clear, actionable tasks or commitments the USER mentioned they need to do. " +
      "Return ONLY a JSON array of strings, where each string is a concise task. " +
      "If no NEW tasks are mentioned by the user in the transcript, you MUST return an empty array []. " +
      "Never use example data or placeholder tasks (like 'Call the dentist' or 'Buy milk') as real output.\n\n" +
      `Transcript:\n${transcript}\n\nTasks JSON:`;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${apiKey}`;

    const body = {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 200, temperature: 0.1 },
    };

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
         throw new Error(`Failed to fetch from Gemini: ${await response.text()}`);
      }
      
      const json = await response.json();
      const textResponse = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "[]";
      
      // Clean up markdown json block if present
      const cleanText = textResponse.replace(/^```json/i, "").replace(/```$/i, "").trim();
      const tasks: string[] = JSON.parse(cleanText);

      if (!Array.isArray(tasks) || tasks.length === 0) {
        logger.info(`No tasks extracted for session ${event.params.sessionId}`);
        return;
      }

      // Add each task to user_todos
      const batch = db.batch();
      const todosRef = db.collection("todos").doc(email).collection("user_todos");

      tasks.forEach((task) => {
        const newTodoRef = todosRef.doc();
        batch.set(newTodoRef, {
          text: task,
          status: "open",
          timestamp: Date.now(),
          sourceSessionId: event.params.sessionId,
          createdAt: FieldValue.serverTimestamp(),
        });
      });

      await batch.commit();
      logger.info(`Added ${tasks.length} tasks for user ${email}`);

    } catch (err) {
      logger.error("Error in processTodos", err);
    }
  }
);
