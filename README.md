# Krikbuzz Live backend

Express API and native WebSocket server for Krikbuzz Live. The health endpoint used by Render is `GET /api/health` and returns `{"status":"ok"}`.

## Deploy on Render

Create a Web Service from this repository and use the included `render.yaml` blueprint. Set `CORS_ORIGINS` to the exact deployed frontend origin (for example `https://krikbuzz-live-frontend.onrender.com`). The backend serves the REST API under `/api/*` and WebSockets at `/ws`.

Configure `DATABASE_URL` with a PostgreSQL connection string. Render generates `JWT_SECRET`; optionally configure admin, demo-fan, and AI-provider variables in the service environment. Do not put backend secrets in the frontend repository.

## Local development

```sh
npm ci
cp .env.example .env.local
npm run dev
```

Set `DATABASE_URL` and a production-strength `JWT_SECRET` when deploying. For local Vite development, the default CORS list permits `http://localhost:5173` and `http://127.0.0.1:5173`.

## Scripts

- `npm start` starts the API and WebSocket server.
- `npm test` runs backend unit and API integration tests.
- `npm run loadtest` runs the WebSocket load test.
- `npm run verify:env` checks configured environment connectivity.
