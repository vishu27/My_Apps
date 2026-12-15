# Smart Meeting Notes & Action-Item Extractor (Challenge 01)

Paste messy meeting notes or upload a `.txt` file. Claude extracts **Key Decisions**, **Action Items** (owner, due date,
priority) and **Open Questions**. You can copy the result as Markdown in one click, or switch to an **Engineering Jira**
or **Executive Email** version.

Built with Node.js and the official Anthropic SDK (`@anthropic-ai/sdk`). Uses model `claude-opus-5-5`.

## Run

Requires Node.js 20 or later.

1. Get an Anthropic API key from https://platform.claude.com, then in PowerShell:
   ```powershell
   $env:ANTHROPIC_API_KEY = "sk-ant-..."
   ```
   (Or skip this and paste the key into the app's "API key" box.)
2. Install and start:
   ```powershell
   npm install
   npm start
   ```
   Or double-click `start.cmd`, which installs dependencies on first run and opens the browser.
3. Open http://localhost:8787 (set `PORT` to use a different port).

Without a key the app runs in a labelled **demo mode** that uses keyword heuristics instead of AI, so the UI can still be shown.

## Files

| File | Purpose |
|---|---|
| `server.js` | Local HTTP server (Node built-in `http`), Claude call through the SDK, JSON schema, validation, normalisation |
| `public/index.html` | UI: input, upload/drag-drop, results, format toggle, copy/download |
| `samples/client-call.txt` | Messy sample to try the upload with |
| `PROMPTS.md` | Key prompts and prompt-design notes |

## Edge cases handled

- Empty or too-short input
- Input over 200k characters is rejected, never silently truncated
- Uploads that aren't .txt, or are over 1 MB
- Files starting with a UTF-8 BOM
- Missing owner or date, shown highlighted as "Unassigned" / "Not specified"
- Relative dates ("Friday") resolved using the meeting date
- Invalid key, rate limits, connection failures, refusals and cut-off responses, each shown as a readable message
- `|` escaped in Markdown tables, and all output HTML-escaped
- Static files can't be read from outside `public/`, and the server listens on localhost only
