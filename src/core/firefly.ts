import fs from "fs";
import { logger } from "./logger";

const IMS_TOKEN_URL = "https://ims-na1.adobelogin.com/ims/token/v3";
const FIREFLY_API_BASE = "https://firefly-api.adobe.io/v3";

/**
 * Manages Adobe IMS OAuth2 access tokens with TTL-based caching
 * and concurrent refresh coalescing.
 */
class TokenManager {
  private token: string | null = null;
  private expiresAt = 0;
  private refreshPromise: Promise<string> | null = null;

  async getToken(): Promise<string> {
    // Return cached if valid (with 5-min buffer)
    if (this.token && Date.now() < this.expiresAt - 300_000) {
      return this.token;
    }
    // Coalesce concurrent refresh calls
    if (!this.refreshPromise) {
      this.refreshPromise = this.refresh();
    }
    return this.refreshPromise;
  }

  /** Force a fresh token (e.g., after a 401). */
  async forceRefresh(): Promise<string> {
    this.token = null;
    this.refreshPromise = null;
    return this.getToken();
  }

  private async refresh(): Promise<string> {
    const clientId = process.env.ADOBE_CLIENT_ID;
    const clientSecret = process.env.ADOBE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error("ADOBE_CLIENT_ID and ADOBE_CLIENT_SECRET must be set");
    }

    try {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "openid,AdobeID,firefly_enterprise,firefly_api,ff_apis",
      });

      const resp = await fetch(IMS_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });

      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Adobe IMS token request failed (${resp.status}): ${text}`);
      }

      const data = (await resp.json()) as { access_token: string; expires_in: number };
      this.token = data.access_token;
      this.expiresAt = Date.now() + data.expires_in * 1000;
      logger.info({ expiresIn: data.expires_in }, "Firefly access token refreshed");
      return this.token;
    } finally {
      this.refreshPromise = null;
    }
  }
}

const tokenManager = new TokenManager();

/**
 * Call the Firefly API with automatic retry, backoff, and 401 refresh.
 */
async function fireflyFetch(
  endpoint: string,
  body: Record<string, unknown>,
  maxRetries = 3
): Promise<any> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const token = await tokenManager.getToken();
    const clientId = process.env.ADOBE_CLIENT_ID!;

    const resp = await fetch(`${FIREFLY_API_BASE}${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "x-api-key": clientId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (resp.ok) return resp.json();

    // 401 — token expired, refresh once and retry
    if (resp.status === 401 && attempt === 0) {
      logger.warn("Firefly 401 — refreshing token and retrying");
      await tokenManager.forceRefresh();
      continue;
    }

    // 429 — rate limited, exponential backoff
    if (resp.status === 429 && attempt < maxRetries) {
      const retryAfter = parseInt(resp.headers.get("Retry-After") ?? "0", 10);
      const delay = retryAfter > 0 ? retryAfter * 1000 : Math.pow(2, attempt) * 1000;
      logger.warn({ attempt, delay }, "Firefly 429 — rate limited, backing off");
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }

    // 500/502/503 — server error, retry with backoff
    if (resp.status >= 500 && attempt < maxRetries) {
      const delay = Math.pow(2, attempt) * 1000;
      logger.warn({ status: resp.status, attempt, delay }, "Firefly server error — retrying");
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }

    // Non-retryable error
    const errorText = await resp.text();
    throw new Error(`Firefly API error (${resp.status}): ${errorText}`);
  }

  throw new Error("Firefly API: max retries exceeded");
}

export interface GenerateImageResult {
  path: string;
  creditsCost: number;
}

/**
 * Generate an image using Adobe Firefly Text-to-Image API.
 * Downloads the result to `outputPath`.
 */
export async function generateImage(
  prompt: string,
  outputPath: string
): Promise<GenerateImageResult> {
  logger.info({ prompt: prompt.slice(0, 80) }, "Generating Firefly image");

  const result = await fireflyFetch("/images/generate", {
    prompt,
    n: 1,
    size: { width: 1920, height: 1080 },
    contentClass: "photo",
  });

  // Firefly returns an array of outputs with pre-signed URLs
  const imageUrl = result?.outputs?.[0]?.image?.url;
  if (!imageUrl) {
    throw new Error("Firefly returned no image output");
  }

  // Download the image
  const imgResp = await fetch(imageUrl);
  if (!imgResp.ok) {
    throw new Error(`Failed to download Firefly image: ${imgResp.status}`);
  }

  const buffer = Buffer.from(await imgResp.arrayBuffer());

  // Validate magic bytes (PNG: 89504E47, JPEG: FFD8FF)
  if (buffer.length < 4) {
    throw new Error("Firefly image is too small to be valid");
  }
  const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (!isPng && !isJpeg) {
    throw new Error("Firefly returned a file that is not a valid PNG or JPEG");
  }

  const dir = require("path").dirname(outputPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPath, buffer);

  logger.info({ outputPath, bytes: buffer.length }, "Firefly image saved");

  return { path: outputPath, creditsCost: 1 };
}
