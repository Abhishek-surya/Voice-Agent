# Voice Agent

An AI-powered voice agent system built with React, Firebase, and Gemini.

## Project Structure

- **`webapp/`**: The frontend application built with React, Vite, and Tailwind CSS.
- **`backend_functions/`**: Firebase Cloud Functions (TypeScript) handling session management, API key retrieval, and task processing.
- **`firestore.rules`**: Security rules for Firestore.
- **`firebase.json`**: Firebase configuration file.

## Features

- **Voice Interaction**: Real-time voice agent capabilities.
- **Session Management**: Securely save and retrieve session data using Firebase.
- **Task Management**: Integrated "To-Do" system synchronized with Firestore.
- **Customizable Agent**: Configure agent behavior and personality via the frontend.

## Getting Started

### Prerequisites

- Node.js (v18 or later)
- Firebase CLI
- A Firebase project with Firestore and Cloud Functions enabled.

### Local Development

#### 1. Setup Firebase
Initialize Firebase in the root directory:
```bash
firebase login
firebase use your-project-id
```

#### 2. Configure Backend
Navigate to `backend_functions`, install dependencies, and set up environment variables:
```bash
cd backend_functions
npm install
cp .env.example .env
# Fill in your GEMINI_API_KEY and other variables in .env
```

#### 3. Configure Frontend
Navigate to `webapp`, install dependencies, and set up environment variables:
```bash
cd webapp
npm install
cp .env.example .env
# Fill in your Firebase configuration variables in .env
```

#### 4. Run Locally
You can run the Firebase Emulator for the backend and the Vite dev server for the frontend:

**Backend (Emulator):**
```bash
cd backend_functions
npm run serve
```

**Frontend:**
```bash
cd webapp
npm run dev
```

## Deployment

To deploy the entire project to Firebase:
```bash
firebase deploy
```

## License

MIT
