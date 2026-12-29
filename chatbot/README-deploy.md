# Kunuz Academy Chat Worker

Cloudflare Worker powering the in-course Q&A chat, transcript search, and quiz mode for Kunuz Academy.

- Deployed automatically by Cloudflare Workers Builds on every push to `main` (root directory: `chatbot`).
- Secrets (set in Cloudflare dashboard, never committed): `GEMINI_API_KEY` (required), `ADMIN_TOKEN` (optional, enables `/stats`).
- Data modules `data-101.js` … `data-104.js` hold timestamped lesson chunks per course.
