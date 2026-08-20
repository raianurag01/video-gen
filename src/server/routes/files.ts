import { Router, Request, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";

interface RouteDependencies {
  outputBase: string;
}

const PUBLIC_DIR = path.resolve(__dirname, "../../../public");
// Ingested media and its derived proxy/thumbnails live here. Serving them is
// what makes browser scrubbing of an uploaded clip possible at all.
const MEDIA_DIR = path.resolve(__dirname, "../../../uploads/media");

export function createFilesRoutes(deps: RouteDependencies): Router {
  const router = Router();

  // Serve arbitrary local video files with HTTP 206 range support
  // GET /files?path=<absolute-path>
  router.get("/", (req: Request, res: Response, next: NextFunction) => {
    try {
      const filePath = path.resolve(String(req.query["path"] ?? ""));
      
      // Sandbox: only serve files under the output or public directories.
      const allowedRoots = [path.resolve(deps.outputBase), PUBLIC_DIR, MEDIA_DIR];
      const isAllowed = allowedRoots.some((root) => {
        const resolvedRoot = path.resolve(root);
        return filePath === resolvedRoot || filePath.startsWith(resolvedRoot + path.sep);
      });

      if (!filePath || !isAllowed || !fs.existsSync(filePath)) {
        res.status(404).json({ error: "file not found" });
        return;
      }

      const stat      = fs.statSync(filePath);
      const total     = stat.size;
      const rangeHdr  = req.headers["range"];

      const CONTENT_TYPES: Record<string, string> = {
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".mov": "video/quicktime",
        ".mkv": "video/x-matroska",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
      };
      const contentType = CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", contentType);

      if (rangeHdr) {
        const match = rangeHdr.match(/bytes=(\d*)-(\d*)/);
        if (!match) {
          res.status(416).send("Range Not Satisfiable");
          return;
        }

        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end   = match[2] ? parseInt(match[2], 10) : total - 1;

        if (start > end || end >= total) {
          res.status(416)
            .setHeader("Content-Range", `bytes */${total}`)
            .send("Range Not Satisfiable");
          return;
        }

        const chunkSize = end - start + 1;
        res.status(206)
          .setHeader("Content-Range",  `bytes ${start}-${end}/${total}`)
          .setHeader("Content-Length", chunkSize);

        fs.createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.setHeader("Content-Length", total);
        fs.createReadStream(filePath).pipe(res);
      }
    } catch (err) {
      next(err);
    }
  });

  return router;
}
