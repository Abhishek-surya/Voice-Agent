import * as admin from "firebase-admin";

if (!admin.apps.length) {
  admin.initializeApp({
    projectId: "voice-agent-system-4ddf4",
  });
}

export const db = admin.firestore();
