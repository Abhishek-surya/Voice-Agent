import { HttpsError } from "firebase-functions/v2/https";

export function requireAuth(context: { auth?: { uid: string; token: { email?: string } } }): string {
  if (!context.auth?.uid) {
    throw new HttpsError("unauthenticated", "You must be signed in to call this function.");
  }
  const email = context.auth.token.email;
  if (!email) {
    throw new HttpsError("unauthenticated", "Authenticated user has no email address.");
  }
  return email;
}
