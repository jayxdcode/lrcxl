# lyrxl

A JavaScript-based application for translation and romanization of lyrics from LRCLib API

## Overview

**lyrxl** is a lyric management and translation system built with Node.js. It provides API endpoints for translation and romanization of song lyrics. The project uses LibSQL for database management and integrates with the Google AI API for intelligent content processing.

## Features

- **Lyric Management** - Store and retrieve song lyrics with rich metadata
- **Translation API** - Translate lyrics using AI-powered endpoints
- **Intelligent Caching** - Normalized database schema for efficient storage and retrieval
- **Sync Support** - Handle both plain and synced lyric results
- **ESM Architecture** - Modern JavaScript module system

## Tech Stack

- **Runtime**: Node.js
- **Language**: JavaScript (100%)
- **Database**: LibSQL
- **API**: Google Generative AI
- **Architecture**: REST API with middleware support

## Getting Started

### Prerequisites

- Node.js (v16 or higher)
- A LibSQL database
- Google AI API credentials

### Installation

1. Clone the repository:
```bash
git clone https://github.com/jayxdcode/lyrxl.git
cd lyrxl
```

2. Install dependencies:
```bash
npm install
```

3. Set up environment variables:
```bash
cp .env.example .env
```

Edit `.env` with your configuration:
- LibSQL database credentials
- Google AI API key
### Running the Server

```bash
npm start
```

### Running Tests

```bash
npm test
```

The project uses Vitest for unit and integration testing.

<br>
The server will start on the configured port.

<br>

## API Endpoints
> All endpoints are rate limited to 10 requests per minute.
> Go past it and you'll hit a `429`


### Unauthenticated

- **GET** `/api/cached/:lrclib_id` - Retrieve cached translations for a specific lyric ID
- **GET** `/cached/:lrclib_id` - Just the same as `/api/cached/:lrclib_id`

Expected output if cached:
```
HTTP 200

{
  lrclib_id: number,
  isPlain:   boolean,
  plain:     { rom: string, transl: string } | null,
  isSynced:  boolean,
  synced:    { rom: string, transl: string } | null,
  cached: true
}
```

Expected output if no cache found:
```
HTTP 400

{
  cached: false
}
```

### Authenticated
> Either pass `Authentication: Bearer API_KEY` or `X-Api-Key: API_KEY`.
> Requests with invalid or missing API keys will receive a 403 or 401 respectively.

- **POST** `/api/translate`
  - Request body:
    ```json
    {
       "lrclib_id": number,
       "synced": boolean,
       "lrcText": "string",
       "title": "string",
       "artist": "string",
       "humanTr": "string" (optional)
    }
    ```
  - Returns translated lyric content using AI processing

> **Note on Plain Lyrics**: The API does not automatically generate plain (untagged) lyrics from synced content. To get a plain translation, you must explicitly pass the `plainLyrics` text from LRCLib and set `synced: false`.

> **Note on `humanTr`**: This field is optional. If provided, it should be a **full English translation** of the song. The AI will use this to accurately align the pre-existing translation with the provided LRC timestamps.

> If the `lrclib_id` or `lrcText` (hashed then crossmatched) already exisis in the cache, it will return the value immediately.

Expected response if a cache is available:
```
HTTP 200

{
  lrclib_id: number,
  isPlain:   boolean,
  plain:     { rom: string, transl: string } | null,
  isSynced:  boolean,
  synced:    { rom: string, transl: string } | null,
}
```

> If no cache hit has been found, the API worker will create a request for Google's Gemini API.
> This would return a `202` (Accepted) alongside the following response.

Expected response if a translation job was created successfully:
```
HTTP 202

{
  job_id:     string,
  status:     string,
  stream_url: "/api/translate/jobs/[job_id]/stream",
  message:    "Translation job queued." | "Job already in progress.",
}
```

### SSE Endpoint
- **GET** `/api/translate/jobs/:job_id/stream` - Server-Sent Events endpoint
  - Opens an SSE connection to receive real-time job status updates
  - Use this endpoint after receiving a `202` response from `/api/translate`
  - The connection emits a single data event with the final job result, then closes

  Event shapes:
  ```json
  { "status": "queued" | "processing", "job_id": "string" }
  { "status": "done", "result": { "rom": "string", "transl": "string", ... } }
  { "status": "failed", "error": "string" }
  { "status": "timed_out" }
  { "status": "not_found" }
  ```

  Example usage:
  ```javascript
  const eventSource = new EventSource('/api/translate/jobs/synced:abc123/stream');
  eventSource.onmessage = (event) => {
    const data = JSON.parse(event.data);
    console.log('Job status:', data.status);
    if (data.status === 'done') {
      console.log('Translation result:', data.result);
      eventSource.close();
    }
  };
  ```

## Error Codes

The API uses standard HTTP status codes:

- `400` - Bad Request (e.g., missing `lrcText`)
- `401` - Unauthorized (API Key missing)
- `403` - Forbidden (Invalid API Key)
- `404` - Not Found (No cache available)
- `429` - Too Many Requests (Rate limit reached)
- `500` - Internal Server Error (Database or general error)
- `503` - Service Unavailable (Redis/AI Provider issues)
- `504` - Gateway Timeout (AI took too long)

## Database Schema

The application uses a normalized database schema with the following main tables:
- `translations` - Translated lyric content
- `song_metadata` - Song information and details
- `plain_results` - Plain (unsynced) lyric results
- `synced_results` - Synchronized lyric data

## Recent Updates (v2.0.5)

- Removed ad-block layer and related dependencies
- Overhauled database schema with normalization
- Enhanced translation API with improved context
- Added JSON response format support
- Improved content extraction with multi-candidate support
- In-flight deduplication improvements
- Dependency updates for security and performance

## Project Status

Active development with regular updates and improvements.

## License

See LICENSE file for details.

## Author

[jayxdcode](https://github.com/jayxdcode)

---

For more information, visit the [repository](https://github.com/jayxdcode/lyrxl).
