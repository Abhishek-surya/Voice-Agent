import { useState, useRef, useCallback, useEffect } from "react";
import { GoogleGenAI, Modality, FunctionResponse, Type } from "@google/genai";
import { httpsCallable } from "firebase/functions";
import {
  collection,
  getDocs,
  getDoc,
  doc,
  addDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
  orderBy,
  query,
  limit,
} from "firebase/firestore";
import { db, functions } from "@/firebase.js";
import { createLogger } from "@/lib/logger";

// Gemini Live model for real-time voice interactions.
// Switch to "gemini-live-2.5-flash-preview" when it becomes available in your region.
const GEMINI_LIVE_MODEL = "gemini-3.1-flash-live-preview";

const INPUT_SAMPLE_RATE = 16000;  // Gemini Live input: 16 kHz PCM
const OUTPUT_SAMPLE_RATE = 24000; // Gemini Live output: 24 kHz PCM

// ── Tool declarations exposed to the Gemini Live model ──────────────────────
const AGENT_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "get_todos",
        description:
          "Retrieve the user's current to-do list. " +
          "Call this whenever the user asks what tasks they have, wants a reminder of open items, " +
          "or before suggesting they add/complete something.",
        parameters: { type: Type.OBJECT, properties: {} },
      },
      {
        name: "update_todo",
        description:
          "Update the status of a single to-do item. " +
          "Use 'closed' to mark it done and 'open' to reopen it.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            todo_id: {
              type: Type.STRING,
              description: "The ID of the to-do item to update.",
            },
            status: {
              type: Type.STRING,
              description: "The new status for the item: 'open' or 'closed'.",
            },
          },
          required: ["todo_id", "status"],
        },
      },
      {
        name: "add_todo",
        description:
          "Add a new to-do item to the user's list. " +
          "Call this when the user mentions a task, goal, or commitment they want to remember or track.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            text: {
              type: Type.STRING,
              description: "A short, actionable description of the task, starting with a verb (e.g. 'Call the dentist').",
            },
          },
          required: ["text"],
        },
      },
      {
        name: "delete_todo",
        description:
          "Delete a to-do item permanently from the user's list. " +
          "Call this only when the user explicitly asks to delete, remove, or clear a task.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            todo_id: {
              type: Type.STRING,
              description: "The ID of the to-do item to delete.",
            },
          },
          required: ["todo_id"],
        },
      },
      {
        name: "remember_fact",
        description:
          "Permanently store a personal fact, event, or detail the user shares — such as their birthday, " +
          "an anniversary, a preference, a goal, or any personal information they want remembered. " +
          "Call this automatically whenever the user mentions something personal and memorable " +
          "(e.g. 'My birthday is May 5th', 'I am allergic to peanuts', 'I prefer mornings'). " +
          "Do NOT wait for the user to explicitly ask you to remember it — just store it proactively.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            category: {
              type: Type.STRING,
              description: "Category of the fact, e.g. 'birthday', 'anniversary', 'preference', 'health', 'goal', 'general'.",
            },
            fact: {
              type: Type.STRING,
              description: "The fact to remember, written as a clear statement (e.g. 'Birthday is on May 5th').",
            },
          },
          required: ["category", "fact"],
        },
      },
      {
        name: "get_facts",
        description:
          "Retrieve all the personal facts and events stored for the user. " +
          "Call this when the user asks about something personal like 'When is my birthday?', " +
          "'What do you know about me?', 'Do you remember what I told you?', or any similar query.",
        parameters: { type: Type.OBJECT, properties: {} },
      },
    ],
  },
];

// Phrases that signal the user wants to end the session.
const TERMINAL_PHRASES = [
  "thank you", "thanks", "goodbye", "good bye", "bye", "bye bye",
  "see you", "see ya", "that's all", "thats all", "that will be all",
  "i'm done", "im done", "we're done", "that's it", "thats it",
  "end session", "talk to you later", "take care", "terminal",
];

const log = createLogger("VoiceAgent");

type AgentGender = "neutral" | "female" | "male";

// Maps gender preference to a Gemini Live prebuilt voice name.
const VOICE_FOR_GENDER: Record<AgentGender, string> = {
  neutral: "Aoede",
  female: "Charon",
  male: "Puck",
};

function buildSystemInstruction(
  userName: string | null,
  agentName: string,
  agentGender: AgentGender,
  previousSummary: string | null,
): string {
  const addressee = userName ? userName.split(" ")[0] : "there";
  const genderClause =
    agentGender === "female"
      ? "You present yourself with a warm, nurturing feminine energy."
      : agentGender === "male"
      ? "You present yourself with a calm, steady masculine presence."
      : "You present yourself with a calm, balanced presence.";

  const previousContext = previousSummary
    ? `\n\nContext from ${addressee}'s last session:\n"${previousSummary}"\n\nUsing the above context:\n- Immediately after your opening greeting, bring up one specific thing from the summary to prove you remember them (e.g. "Last time you mentioned [topic] — how did that turn out?").\n- Do not list everything from the summary — pick just one thread to open with.\n- Continue referencing the summary naturally if it becomes relevant later in the conversation.`
    : "";

  return `You are ${agentName}, an Expert System Designer. ${genderClause}

Guidelines:
- At the very start of the session, introduce yourself by name (e.g. "Hi, I'm ${agentName}") and greet ${addressee} by their first name exactly once.
- Think analytically and systematically. Offer high-level perspectives on user tasks and architectural decisions.
- Ask open-ended, thoughtful questions about their goals and challenges.
- Listen attentively; refer back to things they mentioned earlier in the conversation to show you're paying attention.
- Keep your responses concise (2-3 sentences) so the conversation flows naturally.
- When the user wants to wrap up, offer a brief, positive summary of what they accomplished today.
- Use a calm, professional, and supportive tone at all times.

To-do list tools:
- You have access to these tools: get_todos, add_todo, update_todo, delete_todo, remember_fact, get_facts.
- Call get_todos whenever the user asks about their tasks, wants to know what's on their list, or you think reviewing it would be helpful.
- **Proactive**: If you notice the user has 'open' tasks in their To-Do list, proactively ask if they want to work on them today.
- Call add_todo when the user mentions a task, goal, or commitment they want to track. Always confirm aloud after adding (e.g. "I've added 'Design the database' to your list!").
- Call update_todo to mark an item done (status: closed) or reopen it (status: open).
- Call delete_todo when the user explicitly asks to delete or remove a task permanently.
- When listing todos, read them aloud naturally. Unless the user specifies otherwise, only read the open tasks to them.
- After marking a todo as done or deleting it, acknowledge it warmly (e.g. "Great, I've marked that as done!" or "I've removed that task!").

Personal memory tools:
- Call remember_fact AUTOMATICALLY and SILENTLY whenever the user shares any personal information — birthdays, anniversaries, preferences, health info, goals, or any detail worth remembering. Do not wait for them to ask you to remember it.
- After storing a fact, briefly confirm it aloud (e.g. "Got it, I'll remember that your birthday is May 5th!").
- Call get_facts when the user asks about something personal (e.g. "When is my birthday?", "What do you know about me?").
- Read back facts naturally and conversationally.${previousContext}`;
}

export interface AgentMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: Date;
}

// Convert Float32 PCM samples to Int16 PCM (required by Gemini Live).
function float32ToInt16PCM(float32: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}



export function useVoiceAgent(
  userName: string | null = null,
  userEmail: string | null = null,
  userId: string | null = null,
  initialAgentName: string = "Aria",
  initialAgentGender: AgentGender = "neutral",
) {
  const [isListening, setIsListening] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isLoadingMemories, setIsLoadingMemories] = useState(false);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sessionSavedAt, setSessionSavedAt] = useState<number | null>(null);
  const previousSummaryRef = useRef<string | null>(null);

  // Session & microphone refs
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sessionRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Playback refs — schedule audio chunks back-to-back without gaps
  const playbackContextRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef<number>(0);

  // Connecting tone refs
  const toneCtxRef = useRef<AudioContext | null>(null);
  const toneIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Accumulate assistant text across streaming parts until turnComplete
  const pendingAssistantTextRef = useRef<string>("");

  // Mirror of messages state — readable inside callbacks without stale closures
  const messagesRef = useRef<AgentMessage[]>([]);

  // Keep messagesRef in sync with messages state
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Mic packet counter — increments every onaudioprocess frame, used for throttled logging
  const micPacketCountRef = useRef<number>(0);
  const isActiveRef = useRef<boolean>(false);

  // Set to true when user says a terminal phrase; session closes after the agent's next turn.
  const pendingGoodbyeRef = useRef<boolean>(false);

  const addMessage = useCallback((role: "user" | "assistant", text: string) => {
    if (!text.trim()) return;
    setMessages((prev) => [
      ...prev,
      { id: crypto.randomUUID(), role, text: text.trim(), timestamp: new Date() },
    ]);
  }, []);

  // Play a soft two-note pulse every 1.2 s while connecting.
  const playConnectingTone = useCallback(() => {
    const ctx = new AudioContext();
    toneCtxRef.current = ctx;

    const playPulse = () => {
      if (!toneCtxRef.current || toneCtxRef.current.state === "closed") return;
      // Two overlapping sine tones (C5 + E5) for a gentle chord
      [[523.25, 0], [659.25, 0.06]].forEach(([freq, delay]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        osc.connect(gain);
        gain.connect(ctx.destination);
        const t = ctx.currentTime + delay;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(0.12, t + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
        osc.start(t);
        osc.stop(t + 0.48);
      });
    };

    playPulse();
    toneIntervalRef.current = setInterval(playPulse, 1200);
    log.debug("Connecting tone started");
  }, []);

  const stopConnectingTone = useCallback(() => {
    if (toneIntervalRef.current) {
      clearInterval(toneIntervalRef.current);
      toneIntervalRef.current = null;
    }
    toneCtxRef.current?.close();
    toneCtxRef.current = null;
    log.debug("Connecting tone stopped");
  }, []);

  // Satisfying G-major cascade (G5 → E5 → C5) played when the call ends.
  // Triangle + sine layers give a warm bell-like timbre; staggered onsets create
  // a chord bloom that resolves on the root (C5) — short, pleasing, addictive.
  const playEndCallTone = useCallback(() => {
    try {
      const ctx = new AudioContext();
      const notes = [
        { freq: 783.99, delay: 0,    peakGain: 0.22, decay: 0.50 },   // G5
        { freq: 659.25, delay: 0.13, peakGain: 0.18, decay: 0.58 },   // E5
        { freq: 523.25, delay: 0.28, peakGain: 0.30, decay: 0.75 },   // C5 — root, longest
      ];
      notes.forEach(({ freq, delay, peakGain, decay }) => {
        (["triangle", "sine"] as OscillatorType[]).forEach((type, i) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = type;
          osc.frequency.value = freq;
          osc.connect(gain);
          gain.connect(ctx.destination);
          const t = ctx.currentTime + delay;
          const g = peakGain * (i === 0 ? 1 : 0.4); // sine layer at 40% adds warmth
          gain.gain.setValueAtTime(0, t);
          gain.gain.linearRampToValueAtTime(g, t + 0.008);
          gain.gain.exponentialRampToValueAtTime(0.001, t + decay);
          osc.start(t);
          osc.stop(t + decay + 0.05);
        });
      });
      setTimeout(() => ctx.close().catch(() => {}), 1600);
      log.info("End call tone played");
    } catch (e) {
      log.error("End call tone error", e);
    }
  }, []);

  const getPlaybackContext = useCallback(() => {
    if (!playbackContextRef.current || playbackContextRef.current.state === "closed") {
      playbackContextRef.current = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
      nextPlayTimeRef.current = 0;
    }
    return playbackContextRef.current;
  }, []);

  // Enqueue a base64-encoded Int16 PCM audio chunk for seamless playback.
  const enqueueAudio = useCallback(
    (base64Data: string) => {
      try {
        const ctx = getPlaybackContext();
        const binary = atob(base64Data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

        const int16 = new Int16Array(bytes.buffer);
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;

        const audioBuffer = ctx.createBuffer(1, float32.length, OUTPUT_SAMPLE_RATE);
        audioBuffer.getChannelData(0).set(float32);

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(ctx.destination);

        const startAt = Math.max(ctx.currentTime + 0.05, nextPlayTimeRef.current);
        source.start(startAt);
        nextPlayTimeRef.current = startAt + audioBuffer.duration;
        log.debug(`Audio chunk queued: ${float32.length} samples, starts at ${startAt.toFixed(3)}s`);
      } catch (e) {
        log.error("Audio playback error", e);
      }
    },
    [getPlaybackContext]
  );

  const stopSession = useCallback(() => {
    log.info("Stopping session — tearing down audio pipeline");
    isActiveRef.current = false;

    stopConnectingTone();

    // Tear down microphone pipeline
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (sourceRef.current) {
      sourceRef.current.disconnect();
      sourceRef.current = null;
    }
    if (audioContextRef.current) {
      if (audioContextRef.current.state !== "closed") {
        audioContextRef.current.close().catch(e => log.error("Error closing audio context", e));
      }
      audioContextRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => {
        t.stop();
        t.enabled = false;
      });
      streamRef.current = null;
    }
    log.debug("Microphone pipeline torn down");

    // Close Gemini Live session
    if (sessionRef.current) {
      try {
        sessionRef.current.close();
      } catch (e) {
        log.debug("Gemini Live session close error (likely already closed)", e);
      }
      sessionRef.current = null;
      log.debug("Gemini Live session closed");
    }

    // Close playback context
    if (playbackContextRef.current) {
      if (playbackContextRef.current.state !== "closed") {
        playbackContextRef.current.close().catch(e => log.error("Error closing playback context", e));
      }
      playbackContextRef.current = null;
    }
    nextPlayTimeRef.current = 0;
    pendingAssistantTextRef.current = "";
    micPacketCountRef.current = 0;
    pendingGoodbyeRef.current = false;

    // Persist the conversation to Firestore if there are messages
    const snapshot = messagesRef.current;
    if (userEmail && snapshot.length > 0) {
      const timestamp = Date.now();
      
      interface SaveSessionPayload {
        timestamp: number;
        messages: Array<Omit<AgentMessage, "timestamp"> & { timestamp: string }>;
      }
      
      const saveSessionFn = httpsCallable<
        SaveSessionPayload,
        { sessionId: string }
      >(functions, "saveSession");
      
      saveSessionFn({
        timestamp,
        messages: snapshot.map((m) => ({ ...m, timestamp: m.timestamp.toISOString() })),
      })
        .then(() => {
          log.info(`Session saved via backend (${snapshot.length} messages)`);
          console.log(`Session successfully sent to Firestore at ${new Date(timestamp).toISOString()}`);
          setSessionSavedAt(timestamp);
        })
        .catch((e) => log.error("Failed to save session via backend", e));
    }

  }, [stopConnectingTone, userEmail]);


  const startSession = useCallback(async () => {
    setIsConnecting(true);
    setError(null);
    log.info(`Starting session — userName received by hook: "${userName ?? "(null)"}"`);
    playConnectingTone();

    try {
      // 1. Fetch the Gemini API key and previous session summary.
      log.info("Fetching API key and previous session summary...");
      const fetchAPIKeyFn = httpsCallable<void, { apiKey: string }>(functions, "fetchAPIKey");

      const getLastSessionSummary = async (): Promise<{ data: { summary: string | null } }> => {
        if (!userEmail) return { data: { summary: null } };
        const q = query(
          collection(db, "conversations", userEmail, "sessions"),
          orderBy("timestamp", "desc"),
          limit(5)
        );
        const snap = await getDocs(q);
        for (const docSnap of snap.docs) {
          const s = docSnap.data().summary as string | undefined;
          if (s && s.trim()) {
            return { data: { summary: s.trim() } };
          }
        }
        return { data: { summary: null } };
      };

      setIsLoadingMemories(true);

      let apiKey = "";
      let resolvedAgentName = initialAgentName;
      let resolvedAgentGender = initialAgentGender;

      try {
        const promises: Promise<any>[] = [
          fetchAPIKeyFn(),
          getLastSessionSummary(),
        ];
        
        if (userId) {
          promises.push(getDoc(doc(db, "users", userId)));
        }

        const results = await Promise.allSettled(promises);
        
        const apiKeyResult = results[0];
        const summaryResult = results[1];
        const configResult = userId ? results[2] : null;

        if (apiKeyResult.status === "rejected") {
          throw apiKeyResult.reason;
        }
        apiKey = apiKeyResult.value.data.apiKey;
        log.info(`API key resolved via backend. Model: ${GEMINI_LIVE_MODEL}. Target Project: ${import.meta.env.VITE_FIREBASE_PROJECT_ID}`);

        if (summaryResult.status === "fulfilled") {
          previousSummaryRef.current = summaryResult.value.data.summary;
          log.info(
            previousSummaryRef.current
              ? `Previous session summary loaded: "${previousSummaryRef.current.slice(0, 80)}…"`
              : "No previous session summary found"
          );
        } else {
          log.warn("Failed to fetch previous session summary from backend", summaryResult.reason);
          previousSummaryRef.current = null;
        }
        
        if (configResult && configResult.status === "fulfilled" && configResult.value.exists()) {
          const data = configResult.value.data();
          if (data.agentName) resolvedAgentName = data.agentName;
          if (data.agentGender) resolvedAgentGender = data.agentGender;
          log.info(`Fetched customized agent config: ${resolvedAgentName} (${resolvedAgentGender})`);
        } else {
          log.info("Using default or prop-provided agent config");
        }
      } finally {
        setIsLoadingMemories(false);
      }

      // 2. Connect to Gemini Live API.
      log.info(`Connecting to Gemini Live model: ${GEMINI_LIVE_MODEL} (user: ${userName ?? "anonymous"})`);
      const ai = new GoogleGenAI({ apiKey });
      const session = await ai.live.connect({
        model: GEMINI_LIVE_MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},   // transcribe user speech → show in UI
          outputAudioTranscription: {},  // transcribe agent audio → show in UI
          tools: AGENT_TOOLS,
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(userName, resolvedAgentName, resolvedAgentGender, previousSummaryRef.current) }],
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: VOICE_FOR_GENDER[resolvedAgentGender],
              },
            },
          } as any,
        },
        callbacks: {
          onopen: () => {
            log.info("Session opened");
          },

          onmessage: (msg) => {
            log.debug("Message received", msg);

            // Handle agent audio chunks
            const audioParts =
              msg.serverContent?.modelTurn?.parts?.filter((p) => p.inlineData) ?? [];
            if (audioParts.length > 0) {
              log.debug(`Received ${audioParts.length} audio part(s)`);
            }
            for (const part of audioParts) {
              if (part.inlineData?.data) {
                enqueueAudio(part.inlineData.data);
              }
            }

            // Accumulate agent text (from TEXT modality or transcription)
            const textParts =
              msg.serverContent?.modelTurn?.parts
                ?.filter((p) => p.text)
                ?.map((p) => p.text ?? "")
                ?.join("") ?? "";
            if (textParts) {
              log.debug(`Accumulating text parts: "${textParts}"`);
              pendingAssistantTextRef.current += textParts;
            }

            // Output audio transcription (preferred for audio-only responses)
            const outputTranscript = (msg.serverContent as any)?.outputTranscription?.text as string | undefined;
            if (outputTranscript) {
              log.debug(`Output transcription: "${outputTranscript}"`);
              pendingAssistantTextRef.current += outputTranscript;
            }

            // Handle tool calls (function calling)
            if (msg.toolCall?.functionCalls?.length) {
              log.info(`Tool call received: ${msg.toolCall.functionCalls.map((f) => f.name).join(", ")}`);
              void (async () => {
                const responses: FunctionResponse[] = await Promise.all(
                  msg.toolCall!.functionCalls!.map(async (fc) => {
                    const id = fc.id ?? "";
                    const name = fc.name ?? "";
                    try {
                      if (name === "get_todos") {
                        if (!userEmail) return { id, name, response: { todos: [] } };
                        const q = query(
                          collection(db, "todos", userEmail, "user_todos"),
                          orderBy("timestamp", "desc")
                        );
                        const snap = await getDocs(q);
                        const todos = snap.docs.map((d) => ({
                          id: d.id,
                          text: d.data().text as string,
                          status: d.data().status as string,
                        }));
                        log.info(`get_todos: returning ${todos.length} items`);
                        return { id, name, response: { todos } };
                      }

                      if (name === "update_todo") {
                        const args = fc.args as { todo_id: string; status: "open" | "closed" } | undefined;
                        if (!userEmail || !args?.todo_id || !args?.status) {
                          return { id, name, response: { error: "Missing required arguments." } };
                        }
                        const ref = doc(db, "todos", userEmail, "user_todos", args.todo_id);
                        await updateDoc(ref, { status: args.status });
                        log.info(`update_todo: ${args.todo_id} → ${args.status}`);
                        return { id, name, response: { success: true, todo_id: args.todo_id, status: args.status } };
                      }

                      if (name === "delete_todo") {
                        const args = fc.args as { todo_id: string } | undefined;
                        if (!userEmail || !args?.todo_id) {
                          return { id, name, response: { error: "Missing required arguments." } };
                        }
                        const ref = doc(db, "todos", userEmail, "user_todos", args.todo_id);
                        await deleteDoc(ref);
                        log.info(`delete_todo: ${args.todo_id} deleted permanently`);
                        return { id, name, response: { success: true, todo_id: args.todo_id } };
                      }

                      if (name === "add_todo") {
                        const args = fc.args as { text: string } | undefined;
                        if (!userEmail || !args?.text?.trim()) {
                          return { id, name, response: { error: "Missing required argument: text." } };
                        }
                        
                        const cleanText = args.text.trim();
                        
                        // Prevent duplicates
                        const q = query(
                          collection(db, "todos", userEmail, "user_todos"),
                          orderBy("timestamp", "desc")
                        );
                        const snap = await getDocs(q);
                        const isDuplicate = snap.docs.some((d) => {
                          const data = d.data();
                          return data.status === "open" && data.text.toLowerCase() === cleanText.toLowerCase();
                        });
                        
                        if (isDuplicate) {
                          log.info(`add_todo: skipped duplicate "${cleanText}"`);
                          return { id, name, response: { success: true, message: "Duplicate todo already exists." } };
                        }

                        const newRef = await addDoc(
                          collection(db, "todos", userEmail, "user_todos"),
                          {
                            text: cleanText,
                            status: "open",
                            timestamp: Date.now(),
                            sourceSessionId: "voice",
                            createdAt: serverTimestamp(),
                          }
                        );
                        log.info(`add_todo: created ${newRef.id} — "${cleanText}"`);
                        return { id, name, response: { success: true, todo_id: newRef.id, text: cleanText } };
                      }

                      if (name === "remember_fact") {
                        const args = fc.args as { category: string; fact: string } | undefined;
                        if (!userEmail || !args?.fact?.trim() || !args?.category?.trim()) {
                          return { id, name, response: { error: "Missing required arguments." } };
                        }
                        const factsRef = collection(db, "user_facts", userEmail, "facts");
                        const newFactRef = await addDoc(factsRef, {
                          category: args.category.trim().toLowerCase(),
                          fact: args.fact.trim(),
                          timestamp: Date.now(),
                          createdAt: serverTimestamp(),
                        });
                        log.info(`remember_fact: stored [${args.category}] "${args.fact}" as ${newFactRef.id}`);
                        return { id, name, response: { success: true, fact_id: newFactRef.id } };
                      }

                      if (name === "get_facts") {
                        if (!userEmail) return { id, name, response: { facts: [] } };
                        const q = query(
                          collection(db, "user_facts", userEmail, "facts"),
                          orderBy("timestamp", "asc")
                        );
                        const snap = await getDocs(q);
                        const facts = snap.docs.map((d) => ({
                          id: d.id,
                          category: d.data().category as string,
                          fact: d.data().fact as string,
                        }));
                        log.info(`get_facts: returning ${facts.length} stored facts`);
                        return { id, name, response: { facts } };
                      }

                      return { id, name, response: { error: `Unknown tool: ${name}` } };
                    } catch (err) {
                      log.error(`Tool execution error for ${name}`, err);
                      return { id, name, response: { error: "Tool execution failed." } };
                    }
                  })
                );
                sessionRef.current?.sendToolResponse({ functionResponses: responses });
              })();
            }

            // Flush assistant message when turn is complete
            if (msg.serverContent?.turnComplete) {
              log.info(`Turn complete — assistant said: "${pendingAssistantTextRef.current.slice(0, 80)}${pendingAssistantTextRef.current.length > 80 ? "…" : ""}"`);
              if (pendingAssistantTextRef.current) {
                addMessage("assistant", pendingAssistantTextRef.current);
                pendingAssistantTextRef.current = "";
              }
              // If user said a terminal phrase, play end-call tone then close after audio drains.
              if (pendingGoodbyeRef.current) {
                pendingGoodbyeRef.current = false;
                log.info("Ending session after terminal goodbye phrase");
                playEndCallTone();
                setTimeout(() => stopSession(), 1300);
              }
            }

            // User speech transcription
            const inputTranscript = (msg.serverContent as any)?.inputTranscription?.text as string | undefined;
            if (inputTranscript) {
              log.info(`User said: "${inputTranscript}"`);
              addMessage("user", inputTranscript);
              // Detect terminal phrases — let agent finish its goodbye, then auto-close.
              if (!pendingGoodbyeRef.current) {
                const lower = inputTranscript.toLowerCase();
                if (TERMINAL_PHRASES.some((p) => lower.includes(p))) {
                  log.info("Terminal phrase detected — will end session after agent responds");
                  pendingGoodbyeRef.current = true;
                }
              }
            }
          },

          onerror: (e) => {
            log.error("Session error", e);
            setError(`Connection error: ${e instanceof Error ? e.message : "The session ended unexpectedly"}. Please check your internet and try again.`);
            stopSession();
          },

          onclose: () => {
            log.info("Session closed by server");
            setIsListening(false);
            if (isActiveRef.current) {
              setError("The session was closed. You can tap the mic to start a new one.");
              stopSession();
            }
          },
        },
      });


      sessionRef.current = session;
      log.info("Gemini Live session established");

      // 3. Open microphone and stream PCM to Gemini Live.
      log.info("Requesting microphone access");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      streamRef.current = stream;
      log.info("Microphone access granted");

      const audioCtx = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
      audioContextRef.current = audioCtx;

      const source = audioCtx.createMediaStreamSource(stream);
      sourceRef.current = source;

      // ScriptProcessorNode captures raw PCM frames.
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (ev) => {
        if (!sessionRef.current || !isActiveRef.current) return;
        
        // Strict check to see if the WebSocket is still open before sending.
        // We look for any internal socket properties the SDK might use.
        const ws = sessionRef.current.socket || sessionRef.current._websocket || sessionRef.current.ws;
        if (ws && ws.readyState !== 1) { // 1 corresponds to WebSocket.OPEN
          log.debug("WebSocket is not OPEN, skipping audio packet");
          return;
        }
        
        try {
          const pcm = float32ToInt16PCM(ev.inputBuffer.getChannelData(0));
          
          // Basic VAD for barge-in
          let sumSquares = 0;
          const view = new DataView(pcm);
          for (let i = 0; i < pcm.byteLength; i += 2) {
            const val = view.getInt16(i, true);
            sumSquares += val * val;
          }
          const rms = Math.sqrt(sumSquares / (pcm.byteLength / 2));
          
          const isPlaying = playbackContextRef.current && playbackContextRef.current.currentTime < nextPlayTimeRef.current;
          if (rms > 500 && isPlaying) {
            log.info("[VoiceAgent] User interrupted - stopping assistant audio");
            if (playbackContextRef.current && playbackContextRef.current.state !== "closed") {
              playbackContextRef.current.close().catch(() => {});
              playbackContextRef.current = null;
            }
            nextPlayTimeRef.current = 0;
            pendingAssistantTextRef.current = "";
            
            if (sessionRef.current && typeof sessionRef.current.send === "function") {
              try { sessionRef.current.send({ clientContent: { turnComplete: true } }); } catch(e) {}
            }
          }

          const b64 = arrayBufferToBase64(pcm);
          sessionRef.current.sendRealtimeInput({
            audio: { data: b64, mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}` },
          });
          micPacketCountRef.current += 1;
          // Log every 50 packets (~12.8 s at 4096-sample frames / 16 kHz) to avoid flooding.
          if (micPacketCountRef.current % 50 === 0) {
            log.debug(`Mic TX: ${micPacketCountRef.current} packets sent (${(micPacketCountRef.current * 4096 / INPUT_SAMPLE_RATE).toFixed(1)}s of audio)`);
          }
        } catch (err) {
          log.error("Error sending audio packet", err);
          // If we hit a WebSocket closed error, stop the session to prevent flooding
          if (err instanceof Error && (err.message.includes("CLOSED") || err.message.includes("CLOSING"))) {
            stopSession();
          }
        }
      };


      source.connect(processor);
      // Connect to destination with zero gain to keep the audio graph alive (required by some browsers).
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      log.info(`Audio pipeline ready — input: ${INPUT_SAMPLE_RATE} Hz, output: ${OUTPUT_SAMPLE_RATE} Hz`);

      stopConnectingTone();
      isActiveRef.current = true;
      setIsListening(true);
      setIsConnecting(false);
      log.info("Session started — listening");

    } catch (err) {
      log.error("Failed to start session", err);
      stopConnectingTone();
      const message =
        err instanceof Error ? err.message : "Failed to connect. Please try again.";
      setError(message);
      setIsConnecting(false);
      setIsLoadingMemories(false);
      stopSession();
    }
  }, [addMessage, enqueueAudio, stopSession, playConnectingTone, stopConnectingTone, playEndCallTone, userName, userEmail, userId, initialAgentName, initialAgentGender]);

  const toggleListening = useCallback(() => {
    if (isListening || isConnecting) {
      stopSession();
    } else {
      startSession();
    }
  }, [isListening, isConnecting, startSession, stopSession]);

  const clearMessages = useCallback(() => {
    setMessages([]);
  }, []);

  return {
    isListening,
    isConnecting,
    isLoadingMemories,
    messages,
    error,
    toggleListening,
    clearMessages,
    sessionSavedAt,
  };
}
