# Food Hook

**Live app: https://food-hook.ai.studio/**

Food Hook (formerly Foodlens) is a food-only AI chatbot. Ask it anything about food — recipes, nutrition, health checks, storage, and live cook-along calls — and it answers only about food.

## Try it

Open the live app in your browser — no sign-in needed, Guest mode works:

👉 **https://food-hook.ai.studio/**

## Features

- Food-only chat with real AI answers
- Photo reading — snap a food label and get the ingredients explained
- Voice and video cook-along calls ("Cook with me live")
- Shareable chat links (`/c/<id>`)
- Guest mode — no account required; optional Google sign-in

## Run locally

**Prerequisites:** Node.js

1. Install dependencies:
   `npm install`
2. Set your API keys in `.env.local` (see `.env.example` — never commit real keys):
   - `GEMINI_API_KEY`
   - `GROQ_API_KEY`
3. Run the app:
   `npm run dev`

## Tech

React + Vite + TypeScript frontend, Express + WebSocket backend (see `server.ts`), deployed via Google AI Studio.

View the app in AI Studio: https://ai.studio/apps/ee7c0882-c1be-4d6e-abf9-5e0b2e15270f
