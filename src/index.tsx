/**
 * photos-api - Shared photo storage for kylies.photos and kylieis.online
 *
 * Public Endpoints:
 *   GET /img/{photo-id}?w={width}  - Serve photo with optional resize
 *   GET /gear/{page-id}/{version}.webp?w={width} - Serve a normalized gear image
 *   GET /api/photos                - List photos (with filters)
 *   GET /api/photos/{id}           - Get single photo metadata
 *   GET /api/climb-locations       - One rounded GPS position per outing
 *   GET /docs                      - Swagger UI
 *   GET /openapi.json              - OpenAPI spec
 *
 * Admin Endpoints:
 *   GET /admin                     - Photo grid
 *   GET /admin/photos/{id}         - Photo detail view
 *   PATCH /api/admin/photos/{id}   - Edit photo metadata
 *   PUT /api/admin/photos/{id}/image - Replace the image file in place
 *   POST /api/admin/photos/{id}/caption-suggestion - Suggest a reviewed caption
 *   DELETE /api/admin/photos/{id}  - Validate deletion eligibility; never deletes directly
 *   POST /api/admin/resize         - Custom resize
 *   POST /api/admin/upload         - Upload new photo
 */

import { Hono, type Context, type Next } from "hono";
import type { FC } from "hono/jsx";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { dateInputValue, profilePhoto, type PhotoProfile, UPLOAD_TYPES } from "./photo-metadata";
import { matchExistingLocation, matchExistingLocationText } from "./location-matcher";
import { climbLocations, type GeotaggedClimbPhoto } from "./climb-locations";
import {
  collectionStatements,
  FEATURE_COLLECTIONS,
  FEATURE_SLUGS_SQL,
  featureStatements,
  PUBLICATIONS,
  planPublication,
  publicationFor,
  type PublicationAction,
  VISIBILITIES,
  VISIBILITY_LABELS,
  type Visibility,
} from "./publication";
import {
  exceedsImagesInputLimit,
  IMAGES_INPUT_LIMIT_BYTES,
  originalKey,
  type TransformInput,
  transformInputs,
  transformSourceKey,
} from "./transform-source";
import { imageVersion, staleObjectKeys, versionedImagePath } from "./replace-image";
import { isSiteCode, parseSite, SITES, siteLabel, sitesForValue } from "./sites";
import { MAX_TAG_SUGGESTIONS, parseTags, parseTagSuggestions } from "./tag-suggestions";
import { WorkerEntrypoint } from "cloudflare:workers";
import { type GearImageItem, type GearImageSyncOptions, serveGearImage, syncGearImages } from "./gear-assets";
import { fillAboutCollection } from "./about-collection";

// Supported widths for public image transforms
const ALLOWED_WIDTHS = new Set([200, 400, 800, 1600]);
const MAX_CUSTOM_WIDTH = 2048;

// In-flight transform tracking to prevent duplicate work
const inFlightTransforms = new Map<string, Promise<R2ObjectBody | null>>();

interface Photo {
  id: string;
  notion_id: string | null;
  r2_key: string;
  title: string | null;
  caption: string | null;
  location: string | null;
  date: string | null;
  width: number | null;
  height: number | null;
  blurhash: string | null;
  format: string;
  size_bytes: number | null;
  site: string;
  source: string | null;
  tags: string | null;
  exclude: number;
  status: "active" | "quarantined";
  visibility: "public" | "unlisted" | "private";
  flickr_id: string | null;
  accent_color: string | null;
  source_url: string | null;
  sha256: string | null;
  created_at: string;
  updated_at: string;
}

function tagsForInput(tags: string | null): string {
  if (!tags) return "";
  try {
    const parsed = JSON.parse(tags);
    return Array.isArray(parsed) ? parsed.join(", ") : tags;
  } catch {
    return tags;
  }
}

async function locationFromExistingPhotos(
  db: D1Database,
  latitude: number | null | undefined,
  longitude: number | null | undefined,
  filename: string
): Promise<string | null> {
  const result = await db.prepare(`
    SELECT p.location, e.gps_latitude, e.gps_longitude
    FROM photos p
    LEFT JOIN photo_exif e ON p.id = e.photo_id
    WHERE p.location IS NOT NULL
    LIMIT 2000
  `).all<{ location: string; gps_latitude: number | null; gps_longitude: number | null }>();
  const gpsMatch = latitude != null && longitude != null
    ? matchExistingLocation(latitude, longitude, result.results.flatMap((row) => (
      row.gps_latitude != null && row.gps_longitude != null ? [{
      location: row.location,
      latitude: row.gps_latitude,
      longitude: row.gps_longitude,
      }] : []
    )))?.location
    : null;
  return gpsMatch || matchExistingLocationText(filename, result.results)?.location || null;
}

// ============ ADMIN LAYOUT & COMPONENTS ============

const SiteOptions: FC<{ selected: string[] }> = ({ selected }) => (
  <fieldset class="site-options">
    <legend>visible on</legend>
    {SITES.map((site) => (
      <label class="site-option">
        <input type="checkbox" name="site" value={site.code} checked={selected.includes(site.code)} />
        {site.label}
      </label>
    ))}
  </fieldset>
);

const AdminLayout: FC<{ title: string; children: any }> = ({ title, children }) => (
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>{title} | photos-api admin</title>
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin="" />
      <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Fira+Code:wght@400;500&display=swap" rel="stylesheet" />
      <style dangerouslySetInnerHTML={{ __html: `
        *, *::before, *::after { box-sizing: border-box; }
        
        :root {
          --color-bg: #fafafa;
          --color-bg-card: #ffffff;
          --color-text: #1a1a1a;
          --color-text-muted: #666666;
          --color-accent: #e23500;
          --color-accent-light: rgba(226, 53, 0, 0.1);
          --color-orange: #ffbc2d;
          --gradient: linear-gradient(135deg, var(--color-accent) 0%, var(--color-orange) 100%);
          --space-xs: 0.25rem;
          --space-sm: 0.5rem;
          --space-md: 1rem;
          --space-lg: 1.5rem;
          --space-xl: 2rem;
          --space-2xl: 3rem;
          --radius-sm: 0.375rem;
          --radius-md: 0.5rem;
          --radius-lg: 0.75rem;
          --radius-xl: 1rem;
          --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.05);
          --shadow-md: 0 4px 6px rgba(0, 0, 0, 0.07);
          --shadow-lg: 0 10px 25px rgba(0, 0, 0, 0.1);
          --font-body: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
          --font-mono: 'Fira Code', monospace;
          --max-width: 1400px;
        }
        
        body {
          margin: 0;
          padding: 0;
          font-family: var(--font-body);
          background: var(--color-bg);
          color: var(--color-text);
          line-height: 1.6;
          min-height: 100vh;
        }
        
        /* Header */
        .admin-header {
          background: var(--gradient);
          padding: var(--space-md) var(--space-xl);
          position: sticky;
          top: 0;
          z-index: 100;
          box-shadow: var(--shadow-md);
        }
        .admin-header-inner {
          max-width: var(--max-width);
          margin: 0 auto;
          display: flex;
          justify-content: space-between;
          align-items: center;
        }
        .admin-header a {
          color: white;
          text-decoration: none;
          font-weight: 600;
          font-size: 1.1rem;
        }
        .admin-header nav {
          display: flex;
          gap: var(--space-lg);
        }
        .admin-header nav a {
          font-weight: 500;
          font-size: 0.9rem;
          opacity: 0.9;
          transition: opacity 0.2s;
        }
        .admin-header nav a:hover { opacity: 1; }
        
        /* Main content */
        .admin-main {
          max-width: var(--max-width);
          margin: 0 auto;
          padding: var(--space-xl);
        }
        
        /* Page title */
        .page-title {
          margin-bottom: var(--space-xl);
        }
        .page-title h1 {
          font-size: 1.75rem;
          font-weight: 700;
          margin: 0 0 var(--space-sm);
        }
        .page-title p {
          color: var(--color-text-muted);
          margin: 0;
          font-size: 0.95rem;
        }
        
        /* Photo grid */
        .photo-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
          gap: var(--space-lg);
        }
        
        .photo-card {
          background: var(--color-bg-card);
          border-radius: var(--radius-lg);
          overflow: hidden;
          box-shadow: var(--shadow-sm);
          transition: box-shadow 0.2s, transform 0.2s;
          border-left: 3px solid transparent;
          cursor: pointer;
          text-decoration: none;
          color: inherit;
          display: block;
        }
        .photo-card:hover {
          box-shadow: var(--shadow-lg);
          transform: translateY(-2px);
          border-left-color: var(--color-accent);
        }
        .photo-card img {
          width: 100%;
          height: 160px;
          object-fit: cover;
          display: block;
        }
        .photo-card-info {
          padding: var(--space-sm) var(--space-md);
        }
        .photo-card-title {
          font-weight: 600;
          font-size: 0.9rem;
          margin: 0 0 var(--space-xs);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .photo-card-meta {
          font-size: 0.75rem;
          color: var(--color-text-muted);
          font-family: var(--font-mono);
        }
        .photo-card-tags {
          display: flex;
          flex-wrap: wrap;
          gap: var(--space-xs);
          margin-top: var(--space-sm);
        }
        .photo-card-actions {
          display: flex;
          gap: var(--space-sm);
          padding: 0 var(--space-md) var(--space-md);
        }
        .photo-card-actions a, .photo-card-actions button {
          flex: 1;
          min-height: 36px;
          border-radius: var(--radius-sm);
          border: 1px solid #ddd;
          background: white;
          color: var(--color-text);
          font: inherit;
          font-size: 0.75rem;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          text-decoration: none;
        }
        .photo-card-actions button { color: #b91c1c; border-color: #fecaca; }
        .photo-select { width: 1.15rem; height: 1.15rem; margin: 0; accent-color: var(--color-accent); cursor: pointer; }
        .photo-card { position: relative; }
        .photo-card .photo-select { position: absolute; top: 0.55rem; left: 0.55rem; z-index: 2; width: 1.25rem; height: 1.25rem; }
        .visually-hidden { position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

        .list-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); margin-bottom: var(--space-lg); }
        .list-header h1 { margin: 0; font-size: 1.6rem; font-weight: 700; line-height: 1.1; letter-spacing: -0.02em; }
        .view-switch { display: inline-flex; padding: 3px; border-radius: var(--radius-md); background: #ececec; }
        .view-switch a { padding: 0.35rem 0.85rem; border-radius: calc(var(--radius-md) - 2px); color: var(--color-text-muted); font-size: 0.85rem; font-weight: 600; text-decoration: none; }
        .view-switch a[aria-current="page"] { background: white; color: var(--color-text); box-shadow: var(--shadow-sm); }

        .filter-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-sm); }
        .filter-bar input, .filter-bar select { min-height: 40px; padding: 0.5rem 0.65rem; border: 1px solid #ddd; border-radius: var(--radius-md); background: white; color: var(--color-text); font: inherit; font-size: 0.9rem; }
        .search-field { position: relative; flex: 1 1 280px; min-width: 0; }
        .search-field input { width: 100%; }
        .filter-group { display: flex; flex-wrap: wrap; gap: var(--space-sm); }
        .clear-filters { color: var(--color-accent); font-size: 0.85rem; font-weight: 600; padding: 0 var(--space-xs); }
        .recent-searches { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 20; padding: 4px; border: 1px solid #e5e5e5; border-radius: var(--radius-md); background: white; box-shadow: var(--shadow-lg); }
        .recent-option { padding: 0.45rem 0.6rem; border-radius: var(--radius-sm); font-size: 0.9rem; cursor: pointer; }
        .recent-option::before { content: '↺'; margin-right: 0.5rem; color: var(--color-text-muted); }
        .recent-option[aria-selected="true"] { background: var(--color-accent-light); }
        @media (hover: hover) and (pointer: fine) { .recent-option:hover { background: #f4f4f4; } }
        .recent-clear { display: block; width: 100%; margin-top: 2px; padding: 0.4rem 0.6rem; border: 0; border-top: 1px solid #eee; background: none; color: var(--color-text-muted); font: inherit; font-size: 0.75rem; text-align: left; cursor: pointer; }

        .selection-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm) var(--space-md); padding: var(--space-sm) var(--space-md); margin-bottom: var(--space-md); border-radius: var(--radius-md); background: var(--color-bg-card); box-shadow: var(--shadow-sm); font-size: 0.85rem; }
        .select-page { display: inline-flex; align-items: center; gap: 0.45rem; cursor: pointer; }
        .selected-count { min-width: 6.5rem; color: var(--color-text-muted); font-variant-numeric: tabular-nums; }
        .action-group { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; margin: 0; padding: 0.3rem 0.3rem 0.3rem 0.65rem; border: 0; border-radius: var(--radius-md); background: #f5f5f5; min-width: 0; }
        .action-group legend { float: left; padding: 0; margin-right: 0.15rem; color: var(--color-text-muted); font-size: 0.75rem; font-weight: 600; white-space: nowrap; }
        .action-group select, .action-group input, .action-group button { min-height: 34px; padding: 0.35rem 0.55rem; border: 1px solid #ddd; border-radius: var(--radius-sm); background: white; color: var(--color-text); font: inherit; }
        .action-group input { width: 11rem; }
        .action-group button { font-weight: 600; cursor: pointer; }
        .action-group:disabled { opacity: 0.45; }
        .action-group:disabled button { cursor: not-allowed; }
        .results-meta { margin: 0 0 var(--space-sm); color: var(--color-text-muted); font-size: 0.8rem; font-variant-numeric: tabular-nums; }

        .database-view { overflow-x: auto; background: white; border: 1px solid #e5e5e5; border-radius: var(--radius-md); }
        .database-view table { width: 100%; border-collapse: collapse; min-width: 1200px; font-size: 0.85rem; }
        .database-view th, .database-view td { padding: 0.65rem; text-align: left; border-bottom: 1px solid #eee; vertical-align: middle; }
        .database-view th { position: sticky; top: 0; background: #f7f7f7; white-space: nowrap; }
        .database-view th a { color: inherit; text-decoration: none; }
        .database-view th a:hover { color: var(--color-accent); }
        .database-view td:first-child, .database-view th:first-child { width: 2.25rem; padding-right: 0; }
        .database-view .nowrap { white-space: nowrap; }
        .database-view code { font-size: 0.75rem; }
        .database-view td a { color: var(--color-accent); }
        .database-view img { width: 56px; height: 44px; object-fit: cover; border-radius: 4px; display: block; }
        .tag {
          display: inline-block;
          background: var(--color-accent-light);
          color: var(--color-accent);
          padding: 0.125em 0.5em;
          border-radius: var(--radius-sm);
          font-size: 0.7rem;
          font-weight: 500;
          font-family: var(--font-mono);
        }
        
        /* Pagination */
        .pagination {
          display: flex;
          justify-content: center;
          align-items: center;
          gap: var(--space-lg);
          margin-top: var(--space-2xl);
          padding: var(--space-lg) 0;
        }
        .pagination a, .pagination span {
          padding: var(--space-sm) var(--space-md);
          border-radius: var(--radius-md);
          text-decoration: none;
          font-size: 0.9rem;
        }
        .pagination a {
          background: var(--color-bg-card);
          color: var(--color-accent);
          box-shadow: var(--shadow-sm);
          border: 1px solid var(--color-accent-light);
        }
        .pagination a:hover {
          background: var(--color-accent-light);
        }
        .pagination span {
          color: var(--color-text-muted);
        }
        .pagination .pagination-edge { opacity: 0.4; box-shadow: none; }
        .page-jump { display: inline-flex; align-items: center; gap: var(--space-sm); font-size: 0.9rem; color: var(--color-text-muted); }
        .page-jump input { width: 4.5rem; min-height: 36px; padding: 0.3rem 0.5rem; border: 1px solid #ddd; border-radius: var(--radius-sm); font: inherit; text-align: center; font-variant-numeric: tabular-nums; }
        .page-jump button { min-height: 36px; padding: 0.3rem 0.75rem; border: 1px solid var(--color-accent-light); border-radius: var(--radius-sm); background: white; color: var(--color-accent); font: inherit; font-weight: 600; cursor: pointer; }
        
        /* Detail view */
        .detail-layout {
          display: grid;
          grid-template-columns: 1fr 380px;
          gap: var(--space-2xl);
          align-items: start;
        }
        @media (max-width: 900px) {
          .detail-layout { grid-template-columns: 1fr; }
        }
        
        .detail-image {
          background: var(--color-bg-card);
          border-radius: var(--radius-lg);
          overflow: hidden;
          box-shadow: var(--shadow-md);
        }
        .detail-image img {
          width: 100%;
          display: block;
        }
        .replace-panel { margin-top: var(--space-lg); }
        .replace-panel p { font-size: 0.8rem; color: var(--color-text-muted); margin: 0 0 var(--space-md); }
        .replace-form { display: grid; gap: var(--space-sm); }
        
        .detail-sidebar {
          position: sticky;
          top: 80px;
        }
        .detail-panel {
          background: var(--color-bg-card);
          border-radius: var(--radius-lg);
          padding: var(--space-lg);
          box-shadow: var(--shadow-sm);
          margin-bottom: var(--space-lg);
        }
        .detail-panel h2 {
          font-size: 1.1rem;
          margin: 0 0 var(--space-md);
          font-weight: 600;
        }
        
        .meta-table {
          width: 100%;
          border-collapse: collapse;
        }
        .meta-table td {
          padding: var(--space-sm) 0;
          border-bottom: 1px solid rgba(0,0,0,0.05);
          font-size: 0.85rem;
        }
        .meta-table td:first-child {
          color: var(--color-text-muted);
          font-family: var(--font-mono);
          width: 120px;
        }
        .meta-table td:last-child {
          text-align: right;
          word-break: break-all;
        }
        .meta-table tr:last-child td { border-bottom: none; }
        
        /* Sizes section */
        .sizes-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: var(--space-md);
        }
        .size-item {
          text-align: center;
        }
        .size-item img {
          width: 100%;
          border-radius: var(--radius-sm);
          margin-bottom: var(--space-sm);
        }
        .size-item code {
          font-family: var(--font-mono);
          font-size: 0.75rem;
          background: var(--color-accent-light);
          color: var(--color-accent);
          padding: 0.2em 0.5em;
          border-radius: var(--radius-sm);
        }
        .size-item button {
          margin-top: var(--space-xs);
          background: transparent;
          border: 1px solid var(--color-accent-light);
          color: var(--color-accent);
          padding: var(--space-xs) var(--space-sm);
          border-radius: var(--radius-sm);
          font-size: 0.75rem;
          cursor: pointer;
          font-family: var(--font-body);
        }
        .size-item button:hover {
          background: var(--color-accent-light);
        }
        
        /* Footer */
        .admin-footer {
          background: var(--gradient);
          padding: var(--space-lg) var(--space-xl);
          margin-top: auto;
          text-align: center;
        }
        .admin-footer a {
          color: white;
          text-decoration: none;
          font-weight: 500;
          font-size: 0.85rem;
          opacity: 0.9;
        }
        
        /* Utility */
        .back-link {
          display: inline-flex;
          align-items: center;
          gap: var(--space-sm);
          color: var(--color-accent);
          text-decoration: none;
          font-weight: 500;
          margin-bottom: var(--space-lg);
          font-size: 0.9rem;
        }
        .back-link:hover { text-decoration: underline; }
        
        .empty-state {
          text-align: center;
          padding: var(--space-3xl) var(--space-xl);
          color: var(--color-text-muted);
        }
        .empty-state h2 {
          margin: 0 0 var(--space-sm);
          color: var(--color-text);
        }

        .upload-panel {
          max-width: 720px;
          background: var(--color-bg-card);
          border-radius: var(--radius-xl);
          padding: var(--space-xl);
          box-shadow: var(--shadow-sm);
        }
        .upload-field { margin-bottom: var(--space-lg); }
        .upload-field label {
          display: block;
          margin-bottom: var(--space-xs);
          font-weight: 600;
          font-size: 0.85rem;
        }
        .upload-field input, .upload-field select {
          width: 100%;
          min-height: 46px;
          padding: 0.75rem;
          border: 1px solid #ddd;
          border-radius: var(--radius-md);
          background: white;
          font: inherit;
        }
        .upload-field input[type="file"] {
          min-height: 120px;
          padding: var(--space-lg);
          border: 2px dashed #ccc;
          background: #fafafa;
        }
        .upload-help { color: var(--color-text-muted); font-size: 0.8rem; margin-top: var(--space-xs); }
        .upload-submit {
          width: 100%;
          min-height: 50px;
          border: 0;
          border-radius: var(--radius-md);
          background: var(--gradient);
          color: white;
          font: inherit;
          font-weight: 700;
          cursor: pointer;
        }
        .upload-submit:disabled { opacity: 0.55; cursor: wait; }
        .upload-queue { margin-top: var(--space-lg); display: grid; gap: var(--space-sm); }
        .upload-item {
          padding: 0.75rem;
          border-radius: var(--radius-md);
          background: var(--color-bg);
          font-size: 0.85rem;
        }
        .upload-item.success { border-left: 3px solid #16a34a; }
        .upload-item.error { border-left: 3px solid #dc2626; }
        .edit-form { display: grid; gap: var(--space-md); }
        .edit-form label { display: grid; gap: var(--space-xs); font-size: 0.75rem; font-weight: 600; color: var(--color-text-muted); }
        .edit-form input, .edit-form select, .edit-form textarea {
          width: 100%;
          padding: 0.65rem;
          border: 1px solid #ddd;
          border-radius: var(--radius-md);
          background: white;
          color: var(--color-text);
          font: inherit;
        }
        .edit-form textarea { min-height: 84px; resize: vertical; }
        .edit-row { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-sm); }
        .tag-suggestions { display: flex; flex-wrap: wrap; gap: 0.35rem; margin-top: calc(var(--space-sm) * -1); }
        .tag-chip, .tag-add-all { min-height: 30px; padding: 0.2rem 0.6rem; border: 1px solid var(--color-accent-light); border-radius: 999px; background: var(--color-accent-light); color: var(--color-accent); font: inherit; font-size: 0.78rem; font-weight: 600; cursor: pointer; touch-action: manipulation; }
        .tag-chip.new { background: white; border-style: dashed; }
        .tag-chip:active, .tag-add-all:active { transform: scale(0.97); }
        .tag-add-all { background: none; border-color: transparent; color: var(--color-text-muted); }
        .site-options { display: flex; flex-wrap: wrap; gap: var(--space-sm); margin: 0; padding: 0; border: 0; min-width: 0; }
        .site-options legend { float: left; width: 100%; margin-bottom: var(--space-xs); padding: 0; font-size: 0.75rem; font-weight: 600; color: var(--color-text-muted); }
        .site-option { display: inline-flex !important; align-items: center; gap: 0.45rem !important; padding: 0.5rem 0.75rem; border: 1px solid #ddd; border-radius: var(--radius-md); background: white; color: var(--color-text) !important; font-size: 0.85rem !important; font-weight: 500 !important; cursor: pointer; }
        .site-option input { width: auto !important; margin: 0; accent-color: var(--color-accent); }
        .site-option:has(input:checked) { border-color: var(--color-accent); background: var(--color-accent-light); }
        .site-option:has(input:focus-visible) { outline: 2px solid var(--color-accent); outline-offset: 2px; }
        .edit-checkbox { display: flex !important; grid-template-columns: auto 1fr; align-items: center; }
        .edit-checkbox input { width: auto; }
        .edit-hint { margin: calc(var(--space-sm) * -0.5) 0 0; font-size: 0.75rem; color: var(--color-text-muted); }
        .edit-features { display: grid; gap: var(--space-xs); margin: 0; padding: 0; border: 0; min-width: 0; }
        .edit-features legend { padding: 0; margin-bottom: var(--space-xs); font-size: 0.75rem; font-weight: 600; color: var(--color-text-muted); }
        .edit-features .edit-hint { margin: 0; }
        .edit-submit { border: 0; border-radius: var(--radius-md); padding: 0.75rem; background: var(--gradient); color: white; font-weight: 700; cursor: pointer; }
        .ai-caption-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); }
        .ai-caption-button { border: 1px solid var(--color-accent-light); background: var(--color-accent-light); color: var(--color-accent); border-radius: var(--radius-sm); padding: 0.3rem 0.55rem; font: inherit; font-size: 0.7rem; cursor: pointer; }
        .edit-status { min-height: 1.25rem; font-size: 0.8rem; color: var(--color-text-muted); }
        .edit-status.saved { color: #15803d; font-weight: 700; animation: saved-pop 500ms cubic-bezier(.22,1,.36,1); }
        .edit-status.saved::before { content: '✓'; display: inline-grid; place-items: center; width: 1.25rem; height: 1.25rem; margin-right: 0.4rem; border-radius: 50%; background: #16a34a; color: white; }
        @keyframes saved-pop { 0% { opacity: 0; transform: translateY(4px) scale(.9); } 60% { transform: translateY(0) scale(1.06); } 100% { opacity: 1; transform: scale(1); } }
        @media (prefers-reduced-motion: reduce) { .edit-status.saved { animation: none; } }
        .exif-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-sm); font-size: 0.8rem; }
        .exif-grid div { padding: var(--space-sm); background: var(--color-bg); border-radius: var(--radius-sm); }
        .exif-grid strong { display: block; color: var(--color-text-muted); font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.06em; }
        .location-map { width: 100%; height: 280px; border: 0; border-radius: var(--radius-md); margin-top: var(--space-md); }
        .location-suggestion { margin-top: var(--space-sm); padding: 0.65rem; border-radius: var(--radius-md); background: var(--color-accent-light); font-size: 0.8rem; }
        .location-suggestion button { margin-left: var(--space-sm); border: 0; background: var(--color-accent); color: white; border-radius: var(--radius-sm); padding: 0.3rem 0.6rem; cursor: pointer; }
        .reference-group { margin-bottom: var(--space-md); }
        .reference-group h3 { margin: 0 0 var(--space-xs); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-text-muted); }
        .reference-list { margin: 0; padding-left: 1.1rem; font-size: 0.78rem; max-height: 140px; overflow: auto; }
        .reference-actions { display: flex; gap: var(--space-sm); flex-wrap: wrap; margin-top: var(--space-md); }
        .reference-actions button { border: 1px solid #ddd; background: white; border-radius: var(--radius-sm); padding: 0.5rem 0.7rem; cursor: pointer; }
        .alias-confirm { display: grid; gap: var(--space-xs); margin-top: var(--space-md); }
        .alias-confirm input { width: 100%; padding: 0.55rem; border: 1px solid #ddd; border-radius: var(--radius-sm); }
        .alias-confirm button { border: 1px solid #fecaca; background: #fff; color: #b91c1c; border-radius: var(--radius-sm); padding: 0.55rem; cursor: pointer; }
        @media (max-width: 600px) {
          .admin-main { padding: var(--space-md); }
          .upload-panel { padding: var(--space-lg); }
          .admin-header { padding: 0.75rem var(--space-md); }
          .admin-header nav { gap: var(--space-md); }
          .filter-group, .filter-group select { flex: 1 1 calc(50% - var(--space-sm)); }
          .action-group { flex: 1 1 100%; }
          .action-group:disabled { display: none; }
          .filter-bar input, .filter-bar select, .page-jump input { font-size: 16px; }
          .pagination { gap: var(--space-sm); }
          .edit-row, .exif-grid { grid-template-columns: 1fr; }
        }
      `}} />
    </head>
    <body>
      <header class="admin-header">
        <div class="admin-header-inner">
          <a href="/admin">photos-api admin</a>
          <nav>
            <a href="/admin">photos</a>
            <a href="/admin/upload">upload</a>
            <a href="/docs">api docs</a>
          </nav>
        </div>
      </header>
      <main class="admin-main">
        {children}
      </main>
      <footer class="admin-footer">
        <a href="https://kylieis.online" target="_blank">kylieis.online</a>
      </footer>
    </body>
  </html>
);

// ============ JWT VALIDATION ============

type AppEnv = Env & {
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  AI: Ai;
  CLIMB_LOG_ORIGIN: string;
};

interface ClimbOption {
  id: string;
  title: string | null;
  date: string | null;
  area: string | null;
  state: string | null;
}

let climbOptionsCache: { expiresAt: number; options: ClimbOption[] } | undefined;

async function getClimbOptions(env: AppEnv): Promise<ClimbOption[]> {
  if (climbOptionsCache && climbOptionsCache.expiresAt > Date.now()) return climbOptionsCache.options;
  try {
    const response = await fetch(new URL("/api/climbs/options", env.CLIMB_LOG_ORIGIN), {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`climb-log returned ${response.status}`);
    const body = await response.json() as { climbs?: ClimbOption[] };
    const options = body.climbs || [];
    climbOptionsCache = { expiresAt: Date.now() + 5 * 60_000, options };
    return options;
  } catch (error) {
    console.error("Failed to fetch climb options:", error);
    return [];
  }
}

function climbLabel(climb: ClimbOption): string {
  return [climb.date?.slice(0, 10), climb.title, climb.area, climb.state].filter(Boolean).join(" · ");
}

/** Same-day hikes first, then the remaining hikes in their existing order. */
function orderClimbOptions(options: ClimbOption[], photoDate: string | null): ClimbOption[] {
  const day = photoDate?.slice(0, 10);
  if (!day) return options;
  return [...options.filter((climb) => climb.date?.slice(0, 10) === day), ...options.filter((climb) => climb.date?.slice(0, 10) !== day)];
}

// Filters a hike <select> without ever dropping its current selection.
const CLIMB_FILTER_SCRIPT = `
  function attachClimbFilter(input, select) {
    const all = Array.from(select.options).map(option => ({ value: option.value, text: option.textContent, label: (option.dataset.label || option.textContent || '').toLowerCase() }));
    input.addEventListener('input', () => {
      const query = input.value.toLowerCase().trim();
      const selected = select.value;
      select.innerHTML = '';
      for (const option of all.filter(option => !query || !option.value || option.value === selected || option.label.includes(query))) {
        select.add(new Option(option.text, option.value, false, option.value === selected));
      }
    });
  }
`;

async function setPrimaryClimb(db: D1Database, photoId: string, climbId: string | null): Promise<void> {
  const statements = [
    db.prepare("DELETE FROM photo_climb_links WHERE photo_id = ?").bind(photoId),
  ];
  if (climbId) {
    statements.push(
      db.prepare("UPDATE photo_climb_links SET is_primary = 0 WHERE climb_id = ? AND is_primary = 1").bind(climbId),
      db.prepare("INSERT INTO photo_climb_links (photo_id, climb_id, is_primary) VALUES (?, ?, 1)").bind(photoId, climbId),
    );
  }
  await db.batch(statements);
}

const accessJwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function verifyAccessJWT(request: Request, env: AppEnv): Promise<boolean> {
  const cookieJwt = request.headers.get("Cookie")
    ?.split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith("CF_Authorization="))
    ?.slice("CF_Authorization=".length);
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion") || cookieJwt;
  if (!jwt || !env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return false;

  try {
    const configuredDomain = env.CF_ACCESS_TEAM_DOMAIN.replace(/\/$/, "");
    const issuer = configuredDomain.startsWith("https://")
      ? new URL(configuredDomain).origin
      : `https://${configuredDomain}`;
    let jwks = accessJwks.get(issuer);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
      accessJwks.set(issuer, jwks);
    }
    await jwtVerify(jwt, jwks, { issuer, audience: env.CF_ACCESS_AUD });
    return true;
  } catch {
    return false;
  }
}

// ============ APP SETUP ============

const app = new Hono<{ Bindings: AppEnv }>();

async function resolvePhoto(
  db: D1Database,
  identifier: string
): Promise<Photo | null> {
  const canonical = await db.prepare(`
    SELECT * FROM photos
    WHERE id = ? AND status = 'active' AND visibility IN ('public', 'unlisted')
  `).bind(identifier).first<Photo>();
  if (canonical) return canonical;

  return db.prepare(`
    SELECT p.* FROM photos p
    JOIN photo_aliases a ON a.photo_id = p.id
    WHERE a.alias = ? AND p.status = 'active' AND p.visibility IN ('public', 'unlisted')
    LIMIT 1
  `).bind(identifier).first<Photo>();
}

async function isPhotoActive(db: D1Database, photoId: string): Promise<boolean> {
  const row = await db.prepare(
    "SELECT 1 AS active FROM photos WHERE id = ? AND status = 'active'"
  ).bind(photoId).first<{ active: number }>();
  return row?.active === 1;
}

// CORS for public API routes (excludes admin)
app.use("/api/*", async (c, next) => {
  // Skip wildcard CORS for admin routes - they get restricted CORS below
  if (c.req.path.startsWith("/api/admin")) {
    return next();
  }
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Allow-Methods", "GET, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type");
  if (c.req.method === "OPTIONS") return c.body(null);
  await next();
});

const requireAccess = async (c: Context<{ Bindings: AppEnv }>, next: Next) => {
  if (!(await verifyAccessJWT(c.req.raw, c.env))) {
    return c.json({ error: "Unauthorized" }, 403);
  }
  await next();
};

// Access protects /admin/* but not the exact /admin path. Enter through the
// protected trailing-slash route so first-time visitors receive a login flow.
app.get("/admin", (c) => {
  const url = new URL(c.req.url);
  return c.redirect(`/admin/${url.search}`, 302);
});
app.use("/admin", requireAccess);
app.use("/admin/*", requireAccess);

// Admin API routes require JWT validation with restricted CORS
app.use("/api/admin/*", async (c, next) => {
  // Restricted CORS for admin API - no cross-origin access
  c.header("Access-Control-Allow-Origin", "null");
  c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  c.header("Access-Control-Allow-Headers", "Content-Type, Cf-Access-Jwt-Assertion");
  if (c.req.method === "OPTIONS") return c.body(null);

  const origin = c.req.header("Origin");
  if (origin && origin !== new URL(c.req.url).origin) {
    return c.json({ error: "Cross-origin admin request denied" }, 403);
  }

  return requireAccess(c, next);
});

// ============ PUBLIC API ROUTES (existing) ============

// GET /docs - Swagger UI
app.get("/docs", (c) => {
  const url = new URL(c.req.url);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>photos-api | Documentation</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css">
  <style>body { margin: 0; padding: 0; } .swagger-ui .topbar { display: none; } .swagger-ui .info { margin: 20px 0; }</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = () => {
      SwaggerUIBundle({
        url: '${url.origin}/openapi.json',
        dom_id: '#swagger-ui',
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
        layout: 'BaseLayout',
        defaultModelsExpandDepth: 1,
        docExpansion: 'list',
      });
    };
  </script>
</body>
</html>`;
  return c.html(html);
});

// GET /openapi.json - OpenAPI spec
app.get("/openapi.json", (c) => {
  const url = new URL(c.req.url);
  return c.json(getOpenApiSpec(url.origin));
});

// GET /img/{photo-id}
app.get("/img/:photoId", async (c) => {
  const photoId = c.req.param("photoId");
  const requestedWidth = c.req.query("w");
  const requestedFormat = c.req.query("format");
  const env = c.env;
  const ctx = c.executionCtx;

  if (!photoId) return c.text("Missing photo ID", 400);

  const photo = await resolvePhoto(env.DB, photoId);

  if (!photo) return c.text("Photo not found", 404);

  let r2Key: string;
  let width: number | null = null;
  if (requestedFormat && !Object.hasOwn(TRANSFORM_FORMATS, requestedFormat)) {
    return c.text(`Invalid format. Allowed: ${Object.keys(TRANSFORM_FORMATS).join(", ")}`, 400);
  }
  const output = TRANSFORM_FORMATS[(requestedFormat || "webp") as TransformFormat];

  if (requestedWidth && requestedWidth !== "original") {
    width = parseInt(requestedWidth, 10);
    if (!ALLOWED_WIDTHS.has(width)) {
      return c.text(
        `Invalid width. Allowed: ${Array.from(ALLOWED_WIDTHS).join(", ")}, original`,
        400
      );
    }
    r2Key = `${photo.r2_key}/w${width}.${output.extension}`;
  } else {
    r2Key = `${photo.r2_key}/original.${photo.format}`;
  }

  let object = await env.PHOTOS_BUCKET.get(r2Key);

  if (!object && width) {
    object = await getOrCreateTransform(env, ctx, photo, width, r2Key, output.contentType);
  }

  if (!object) {
    const originalKey = `${photo.r2_key}/original.${photo.format}`;
    object = await env.PHOTOS_BUCKET.get(originalKey);

    if (!object) return c.text("Photo file not found", 404);

    return new Response(object.body, {
      headers: {
        "Content-Type": object.httpMetadata?.contentType || `image/${photo.format}`,
        "Cache-Control": "public, max-age=3600",
        "X-Transform-Failed": "true",
      },
    });
  }

  const contentType = width
    ? output.contentType
    : object.httpMetadata?.contentType || `image/${photo.format}`;

  return new Response(object.body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "ETag": object.etag,
    },
  });
});

// GET /gear/{page-id}/{version}.{webp|png} - gear images synced from Notion
app.get("/gear/:id{[0-9a-f-]{36}}/:file{[0-9a-f]{12}\\.(?:webp|png)}", async (c) => {
  const [version, ext] = c.req.param("file").split(".");
  return serveGearImage(c.env, c.req.param("id"), version, ext, c.req.query("w"));
});

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

function collectionSearchFilter(query: string | undefined): { sql: string; params: string[] } {
  const q = query?.trim().toLowerCase().slice(0, 100) || "";
  if (!q) return { sql: "", params: [] };

  const pattern = `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const clauses = ["title LIKE ? ESCAPE '\\'", "caption LIKE ? ESCAPE '\\'", "location LIKE ? ESCAPE '\\'", "tags LIKE ? ESCAPE '\\'"]
    .map((clause) => `p.${clause}`);
  const params = [pattern, pattern, pattern, pattern];

  if (/^\d{4}$/.test(q)) {
    clauses.push("p.date LIKE ?");
    params.push(`${q}%`);
  }
  const month = q.length >= 3 ? MONTH_NAMES.findIndex((name) => name.startsWith(q)) : -1;
  if (month >= 0) {
    clauses.push("substr(p.date, 6, 2) = ?");
    params.push(String(month + 1).padStart(2, "0"));
  }

  return { sql: `AND (${clauses.join(" OR ")})`, params };
}

// GET /api/photos
app.get("/api/photos", async (c) => {
  const url = new URL(c.req.url);
  const site = url.searchParams.get("site");

  const limitParam = parseInt(url.searchParams.get("limit") || "50", 10);
  const limit = Number.isNaN(limitParam) ? 50 : Math.min(Math.max(1, limitParam), 100);

  const offsetParam = parseInt(url.searchParams.get("offset") || "0", 10);
  const offset = Number.isNaN(offsetParam) ? 0 : Math.max(0, offsetParam);

  let query = "SELECT * FROM photos WHERE exclude = 0 AND status = 'active' AND visibility = 'public'";
  const params: (string | number)[] = [];

  if (site) {
    query += " AND (site = ? OR site = 'both')";
    params.push(site);
  }

  query += " ORDER BY date DESC LIMIT ? OFFSET ?";
  params.push(limit, offset);

  const result = await c.env.DB.prepare(query).bind(...params).all<Photo>();

  return c.json({
    photos: result.results,
    meta: { limit, offset, count: result.results.length },
  });
});

// GET /api/collections/{slug}/photos
app.get("/api/collections/:slug/photos", async (c) => {
  const slug = c.req.param("slug");
  const collection = await c.env.DB.prepare(
    "SELECT slug, title, description FROM collections WHERE slug = ? AND is_public = 1"
  ).bind(slug).first<{ slug: string; title: string; description: string | null }>();

  if (!collection) return c.json({ error: "Collection not found" }, 404);

  const limitParam = parseInt(c.req.query("limit") || "50", 10);
  const limit = Number.isNaN(limitParam) ? 50 : Math.min(Math.max(1, limitParam), 100);
  const offsetParam = parseInt(c.req.query("offset") || "0", 10);
  const offset = Number.isNaN(offsetParam) ? 0 : Math.max(0, offsetParam);
  const search = collectionSearchFilter(c.req.query("q"));

  const where = `
    WHERE pc.collection_slug = ?
      AND p.status = 'active'
      AND (p.visibility = 'public' OR (p.visibility = 'unlisted' AND pc.collection_slug IN (${FEATURE_SLUGS_SQL})))
      ${search.sql}`;
  const [result, count] = await Promise.all([
    c.env.DB.prepare(`
      SELECT p.* FROM photos p
      JOIN photo_collections pc ON pc.photo_id = p.id
      ${where}
      ORDER BY pc.position IS NULL, pc.position, p.date DESC, p.id
      LIMIT ? OFFSET ?
    `).bind(slug, ...search.params, limit, offset).all<Photo>(),
    c.env.DB.prepare(`
      SELECT COUNT(*) AS total FROM photos p
      JOIN photo_collections pc ON pc.photo_id = p.id
      ${where}
    `).bind(slug, ...search.params).first<{ total: number }>(),
  ]);

  return c.json({
    collection,
    photos: result.results,
    meta: { limit, offset, count: result.results.length, total: count?.total ?? 0 },
  });
});

// GET /api/people/{slug}/photos
app.get("/api/people/:slug/photos", async (c) => {
  const slug = c.req.param("slug");
  const person = await c.env.DB.prepare(
    "SELECT slug, display_name FROM people WHERE slug = ? AND is_public = 1"
  ).bind(slug).first<{ slug: string; display_name: string }>();

  if (!person) return c.json({ error: "Person not found" }, 404);

  const limitParam = parseInt(c.req.query("limit") || "50", 10);
  const limit = Number.isNaN(limitParam) ? 50 : Math.min(Math.max(1, limitParam), 100);
  const offsetParam = parseInt(c.req.query("offset") || "0", 10);
  const offset = Number.isNaN(offsetParam) ? 0 : Math.max(0, offsetParam);

  const result = await c.env.DB.prepare(`
    SELECT p.* FROM photos p
    JOIN photo_people pp ON pp.photo_id = p.id
    WHERE pp.person_slug = ?
      AND p.status = 'active'
      AND p.visibility = 'public'
    ORDER BY pp.position IS NULL, pp.position, p.date DESC
    LIMIT ? OFFSET ?
  `).bind(slug, limit, offset).all<Photo>();

  return c.json({
    person,
    photos: result.results,
    meta: { limit, offset, count: result.results.length },
  });
});

// GET /api/photos/{id-or-alias}
app.get("/api/photos/:id", async (c) => {
  const id = c.req.param("id");
  const photo = await resolvePhoto(c.env.DB, id);

  if (!photo) return c.json({ error: "Photo not found" }, 404);
  return c.json(photo);
});

app.get("/api/climb-photos", async (c) => {
  const result = await c.env.DB.prepare(`
    SELECT l.climb_id, l.photo_id, l.is_primary, p.date AS photo_date
    FROM photo_climb_links l
    JOIN photos p ON p.id = l.photo_id
    WHERE p.status = 'active' AND p.visibility IN ('public', 'unlisted')
    ORDER BY l.climb_id, l.is_primary DESC, p.date DESC, p.id
  `).all();
  return c.json({ assignments: result.results || [] });
});

// One approximate (2-decimal) position per outing, from its linked photos' GPS.
app.get("/api/climb-locations", async (c) => {
  const result = await c.env.DB.prepare(`
    SELECT l.climb_id, l.photo_id, l.is_primary, e.gps_latitude, e.gps_longitude, e.gps_altitude
    FROM photo_climb_links l
    JOIN photos p ON p.id = l.photo_id
    JOIN photo_exif e ON e.photo_id = l.photo_id
    WHERE p.status = 'active' AND p.visibility IN ('public', 'unlisted')
      AND e.gps_latitude IS NOT NULL AND e.gps_longitude IS NOT NULL
  `).all<GeotaggedClimbPhoto>();
  return c.json({ locations: climbLocations(result.results || []) });
});

// Redirect root to docs
app.get("/", (c) => c.redirect("/docs", 302));

// ============ ADMIN UI ROUTES ============

// GET /admin/ - Photo Grid
app.get("/admin/", async (c) => {
  const url = new URL(c.req.url);
  const pageParam = parseInt(url.searchParams.get("page") || "1", 10);
  const requestedPage = Number.isNaN(pageParam) || pageParam < 1 ? 1 : pageParam;
  const perPage = 50;
  const q = url.searchParams.get("q")?.trim() || "";
  const visibility = url.searchParams.get("visibility") || "";
  const status = url.searchParams.get("status") || "";
  const source = url.searchParams.get("source") || "";
  const siteParam = url.searchParams.get("site") || "";
  const site = isSiteCode(siteParam) ? siteParam : "";
  const view = url.searchParams.get("view") === "table" ? "table" : "grid";
  const sortFields: Record<string, string> = { title: "title", caption: "caption", location: "location", date: "date", tags: "tags", site: "site", source: "source", visibility: "visibility", status: "status", created: "created_at" };
  const sort = sortFields[url.searchParams.get("sort") || ""] ? url.searchParams.get("sort")! : "date";
  const direction = url.searchParams.get("dir") === "asc" ? "asc" : "desc";
  const where: string[] = [];
  const params: string[] = [];
  if (q) {
    where.push("(id LIKE ? OR title LIKE ? OR caption LIKE ? OR location LIKE ? OR tags LIKE ?)");
    const pattern = `%${q}%`;
    params.push(pattern, pattern, pattern, pattern, pattern);
  }
  if (visibility) { where.push("visibility = ?"); params.push(visibility); }
  if (status) { where.push("status = ?"); params.push(status); }
  if (source) { where.push("source = ?"); params.push(source); }
  if (site) { where.push("(site = ? OR site = 'both')"); params.push(site); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const countResult = await c.env.DB.prepare(
    `SELECT COUNT(*) as total FROM photos ${whereSql}`
  ).bind(...params).first<{ total: number }>();

  const total = countResult?.total || 0;
  const totalPages = Math.ceil(total / perPage);
  const page = Math.min(requestedPage, Math.max(totalPages, 1));
  const offset = (page - 1) * perPage;

  const result = await c.env.DB.prepare(
    `SELECT * FROM photos ${whereSql} ORDER BY ${sortFields[sort]} ${direction.toUpperCase()}, id ASC LIMIT ? OFFSET ?`
  )
    .bind(...params, perPage, offset)
    .all<Photo>();
  const photos = result.results || [];
  const hasFilters = Boolean(q || visibility || status || source || site);

  const origin = url.origin;
  const listUrl = (changes: Record<string, string | null>) => {
    const params = new URLSearchParams(url.searchParams);
    params.delete("partial");
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) params.delete(key);
      else params.set(key, value);
    }
    return `/admin/?${params}`;
  };
  const pageUrl = (targetPage: number) => listUrl({ page: String(targetPage) });
  const keptParams = [...url.searchParams].filter(([key]) => key !== "page" && key !== "partial");
  const countLabel = `${total.toLocaleString("en-US")} ${total === 1 ? "photo" : "photos"}`;
  const tableColumns = [
    ["title", "title"], ["caption", "caption"], ["location", "location"], ["date", "date"],
    ["tags", "tags"], ["site", "site"], ["source", "source"], [null, "size"],
    ["visibility", "visibility"], ["status", "status"],
  ] as const;

  const resultView = (
    <div id="database-results">
      <p id="photo-count" class="results-meta">{countLabel}{totalPages > 1 ? ` · page ${page} of ${totalPages}` : ""}</p>
      {photos.length === 0 ? (
        <div class="empty-state">
          <h2>no photos match</h2>
          <p>{hasFilters ? "Try a shorter search or clear the filters." : "Upload some photos to get started."}</p>
        </div>
      ) : view === "table" ? (
        <div class="database-view">
          <table>
            <thead><tr>
              <th><span class="visually-hidden">select</span></th><th>photo</th><th>id</th>
              {tableColumns.map(([key, label]) => {
                if (!key) return <th>{label}</th>;
                const nextDir = sort === key && direction === "asc" ? "desc" : "asc";
                return <th aria-sort={sort === key ? (direction === "asc" ? "ascending" : "descending") : undefined}>
                  <a href={listUrl({ sort: key, dir: nextDir, page: "1" })}>{label}{sort === key ? (direction === "asc" ? " ↑" : " ↓") : ""}</a>
                </th>;
              })}
            </tr></thead>
            <tbody>
              {photos.map((photo) => <tr data-photo-row={photo.id}>
                <td><input class="photo-select" type="checkbox" value={photo.id} aria-label={`Select ${photo.title || photo.id}`} /></td>
                <td><a href={`/admin/photos/${photo.id}`}><img src={`${origin}${versionedImagePath(photo.id, imageVersion(photo), 200)}`} alt={photo.title || "photo"} loading="lazy" /></a></td>
                <td><a href={`/admin/photos/${photo.id}`}><code>{photo.id}</code></a></td>
                <td>{photo.title || "—"}</td><td>{photo.caption || "—"}</td><td>{photo.location || "—"}</td><td class="nowrap">{photo.date || "—"}</td><td>{parseTags(photo.tags).join(", ") || "—"}</td><td class="nowrap">{siteLabel(photo.site)}</td><td>{photo.source || "—"}</td><td class="nowrap">{photo.width && photo.height ? `${photo.width}×${photo.height}` : "—"}</td><td title={VISIBILITY_LABELS[photo.visibility]?.description}>{VISIBILITY_LABELS[photo.visibility]?.label ?? photo.visibility}</td><td>{photo.status}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      ) : (
        <div class="photo-grid">
          {photos.map((photo) => <article class="photo-card" key={photo.id} data-photo-id={photo.id}>
            <input class="photo-select" type="checkbox" value={photo.id} aria-label={`Select ${photo.title || photo.id}`} />
            <a href={`/admin/photos/${photo.id}`}><img src={`${origin}${versionedImagePath(photo.id, imageVersion(photo), 200)}`} alt={photo.title || "photo"} loading="lazy" /></a>
            <div class="photo-card-info"><a href={`/admin/photos/${photo.id}`} class="photo-card-title">{photo.title || "untitled"}</a><div class="photo-card-meta">{photo.date || "no date"}{photo.width && photo.height ? ` · ${photo.width}x${photo.height}` : ""}</div><div class="photo-card-tags"><span class="tag">{siteLabel(photo.site)}</span><span class="tag">{VISIBILITY_LABELS[photo.visibility]?.label ?? photo.visibility}</span><span class="tag">{photo.status}</span></div></div>
            <div class="photo-card-actions"><a href={`/admin/photos/${photo.id}`}>edit</a><button type="button" class="delete-photo" data-photo-id={photo.id}>delete</button></div>
          </article>)}
        </div>
      )}
      {totalPages > 1 && <nav class="pagination" aria-label="pages">
        {page > 1 ? <a href={pageUrl(page - 1)}>← previous</a> : <span class="pagination-edge" aria-hidden="true">← previous</span>}
        <form class="page-jump" method="get" action="/admin/">
          {keptParams.map(([key, value]) => <input type="hidden" name={key} value={value} />)}
          <label>page <input type="number" name="page" min="1" max={totalPages} value={page} inputmode="numeric" enterkeyhint="go" aria-label={`Page number, 1 to ${totalPages}`} /> of {totalPages}</label>
          <button type="submit">go</button>
        </form>
        {page < totalPages ? <a href={pageUrl(page + 1)}>next →</a> : <span class="pagination-edge" aria-hidden="true">next →</span>}
      </nav>}
    </div>
  );
  if (url.searchParams.get("partial") === "1") return c.html(resultView);

  return c.html(
    <AdminLayout title="photos">
      <div class="list-header">
        <h1>photos</h1>
        <nav class="view-switch" aria-label="view">
          <a href={listUrl({ view: null, page: null })} aria-current={view === "grid" ? "page" : undefined}>grid</a>
          <a href={listUrl({ view: "table", page: null })} aria-current={view === "table" ? "page" : undefined}>table</a>
        </nav>
      </div>
      <form id="admin-filters" class="filter-bar" method="get" action="/admin/" role="search">
        {view === "table" && <input type="hidden" name="view" value="table" />}
        {url.searchParams.has("sort") && <input type="hidden" name="sort" value={sort} />}
        {url.searchParams.has("dir") && <input type="hidden" name="dir" value={direction} />}
        <div class="search-field">
          <input id="admin-search" type="search" name="q" value={q} placeholder="search title, caption, location, tags, or ID" autocomplete="off" enterkeyhint="search" aria-label="search photos" aria-controls="recent-searches" aria-expanded="false" aria-autocomplete="list" />
          <div id="recent-searches" class="recent-searches" role="listbox" aria-label="recent searches" hidden></div>
        </div>
        <div class="filter-group" role="group" aria-label="filters">
          <select name="site" aria-label="site"><option value="">all sites</option>{SITES.map((option) => <option value={option.code} selected={site === option.code}>{option.label}</option>)}</select>
          <select name="visibility" aria-label="visibility"><option value="">any visibility</option>{VISIBILITIES.map(value => <option value={value} selected={visibility === value}>{VISIBILITY_LABELS[value].label}</option>)}</select>
          <select name="status" aria-label="status"><option value="">any status</option>{['active', 'quarantined'].map(value => <option value={value} selected={status === value}>{value}</option>)}</select>
          <select name="source" aria-label="source"><option value="">any source</option>{['upload', 'desktop', 'blog', 'flickr', 'cloudflare-images'].map(value => <option value={value} selected={source === value}>{value}</option>)}</select>
        </div>
        <a id="clear-filters" class="clear-filters" href={listUrl({ q: null, site: null, visibility: null, status: null, source: null, page: null })} hidden={!hasFilters}>clear</a>
        <button type="submit" class="visually-hidden">apply filters</button>
      </form>
      <div class="selection-bar">
        <label class="select-page"><input id="select-page" type="checkbox" /> select page</label>
        <span id="selected-count" class="selected-count">none selected</span>
        <fieldset class="action-group" disabled>
          <legend>move or quarantine</legend>
          <select id="bulk-action" aria-label="action">
            <option value="">choose…</option>
            <optgroup label="visibility"><option value="portfolio">Listed</option><option value="editorial">Link-only</option><option value="private">Private</option></optgroup>
            <optgroup label="status"><option value="activate">activate</option><option value="quarantine">quarantine</option></optgroup>
          </select>
          <button id="apply-bulk" type="button">apply</button>
        </fieldset>
        <fieldset class="action-group" disabled>
          <legend>set a property</legend>
          <select id="bulk-field" aria-label="property"><option value="">choose…</option><option value="title">title</option><option value="caption">caption</option><option value="location">location</option><option value="date">date</option><option value="tags">tags</option><option value="site">site</option><option value="visibility">visibility</option></select>
          <input id="bulk-value" placeholder="new value" aria-label="new value" />
          <button id="apply-property" type="button">set</button>
        </fieldset>
      </div>
      {resultView}
      <script dangerouslySetInnerHTML={{ __html: `
            let searchTimer;
            let saveTimer;
            let latestSearch = 0;
            let lastClicked = null;
            const form = document.getElementById('admin-filters');
            const search = document.getElementById('admin-search');
            const selections = () => Array.from(document.querySelectorAll('.photo-select'));
            const updateSelectedCount = () => {
              const count = selections().filter(input => input.checked).length;
              document.getElementById('selected-count').textContent = count ? count + ' selected' : 'none selected';
              document.querySelectorAll('.action-group').forEach(group => { group.disabled = count === 0; });
            };
            document.addEventListener('click', (event) => {
              const box = event.target.closest('.photo-select');
              if (!box) return;
              const boxes = selections();
              if (event.shiftKey && lastClicked && boxes.includes(lastClicked)) {
                const [start, end] = [boxes.indexOf(lastClicked), boxes.indexOf(box)].sort((a, b) => a - b);
                boxes.slice(start, end + 1).forEach(input => { input.checked = box.checked; });
              }
              lastClicked = box;
              updateSelectedCount();
            });
            document.addEventListener('change', (event) => {
              if (event.target.matches('.photo-select')) updateSelectedCount();
              if (event.target.id === 'select-page') { selections().forEach(input => { input.checked = event.target.checked; }); updateSelectedCount(); }
            });

            const RECENTS_KEY = 'photos-admin:recent-searches';
            const recentList = document.getElementById('recent-searches');
            const loadRecents = () => { try { return JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]').filter(item => typeof item === 'string'); } catch { return []; } };
            const saveRecent = (query) => {
              query = query.trim();
              if (query.length < 2) return;
              const lower = query.toLowerCase();
              const kept = loadRecents().filter(item => { const other = item.toLowerCase(); return other !== lower && !lower.startsWith(other); });
              localStorage.setItem(RECENTS_KEY, JSON.stringify([query, ...kept].slice(0, 8)));
            };
            let activeRecent = -1;
            const closeRecents = () => { recentList.hidden = true; search.setAttribute('aria-expanded', 'false'); search.removeAttribute('aria-activedescendant'); activeRecent = -1; };
            const openRecents = () => {
              const typed = search.value.trim().toLowerCase();
              const items = loadRecents().filter(item => !typed || (item.toLowerCase().includes(typed) && item.toLowerCase() !== typed));
              if (!items.length) return closeRecents();
              recentList.replaceChildren(...items.map((item, index) => {
                const option = document.createElement('div');
                option.className = 'recent-option'; option.id = 'recent-' + index; option.setAttribute('role', 'option');
                option.textContent = item; option.dataset.value = item;
                return option;
              }));
              const clear = document.createElement('button');
              clear.type = 'button'; clear.className = 'recent-clear'; clear.textContent = 'clear recent searches';
              recentList.appendChild(clear);
              recentList.hidden = false; search.setAttribute('aria-expanded', 'true'); activeRecent = -1;
            };
            const chooseRecent = (value) => { search.value = value; closeRecents(); saveRecent(value); refreshSearch(); };
            search.addEventListener('focus', openRecents);
            search.addEventListener('click', () => { if (recentList.hidden) openRecents(); });
            search.addEventListener('blur', () => { setTimeout(closeRecents, 120); if (search.value.trim()) saveRecent(search.value); });
            search.addEventListener('keydown', (event) => {
              const options = Array.from(recentList.querySelectorAll('.recent-option'));
              if (event.key === 'Escape') return closeRecents();
              if (recentList.hidden || !options.length) return;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                activeRecent = (activeRecent + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
                options.forEach((option, index) => option.setAttribute('aria-selected', String(index === activeRecent)));
                search.setAttribute('aria-activedescendant', options[activeRecent].id);
              } else if (event.key === 'Enter' && activeRecent >= 0) {
                event.preventDefault(); chooseRecent(options[activeRecent].dataset.value);
              }
            });
            recentList.addEventListener('mousedown', (event) => {
              event.preventDefault();
              const option = event.target.closest('.recent-option');
              if (option) return chooseRecent(option.dataset.value);
              if (event.target.closest('.recent-clear')) { localStorage.removeItem(RECENTS_KEY); closeRecents(); }
            });

            const refreshSearch = async () => {
              const params = new URLSearchParams(location.search);
              for (const [key, value] of new FormData(form)) { if (value) params.set(key, value); else params.delete(key); }
              params.delete('page'); params.set('partial', '1');
              const requestId = ++latestSearch;
              const response = await fetch('/admin/?' + params, { headers: { 'X-Requested-With': 'fetch' } });
              if (!response.ok || requestId !== latestSearch) return;
              const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
              const fresh = doc.getElementById('database-results');
              if (fresh) { document.getElementById('database-results')?.replaceWith(fresh); }
              params.delete('partial'); history.replaceState({}, '', '/admin/?' + params);
              const filtered = ['q', 'site', 'visibility', 'status', 'source'].some(key => params.get(key));
              document.getElementById('clear-filters').hidden = !filtered;
              document.getElementById('select-page').checked = false; lastClicked = null; updateSelectedCount();
            };
            search.addEventListener('input', () => {
              openRecents();
              clearTimeout(searchTimer); searchTimer = setTimeout(refreshSearch, 250);
              clearTimeout(saveTimer); saveTimer = setTimeout(() => saveRecent(search.value), 2000);
            });
            form.addEventListener('change', (event) => { if (event.target.matches('select')) refreshSearch(); });
            form.addEventListener('submit', (event) => { event.preventDefault(); saveRecent(search.value); closeRecents(); refreshSearch(); });
            document.getElementById('apply-bulk').addEventListener('click', async () => {
              const ids = selections().filter(input => input.checked).map(input => input.value);
              const select = document.getElementById('bulk-action');
              const action = select.value;
              if (!ids.length || !action) return alert('Choose an action first.');
              if (!confirm('Apply "' + select.selectedOptions[0].textContent + '" to ' + ids.length + ' photos?')) return;
              const response = await fetch('/api/admin/photos/bulk', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, action }) });
              const result = await response.json(); if (!response.ok) return alert(result.error || 'bulk update failed'); location.reload();
            });
            document.getElementById('bulk-field').addEventListener('change', (event) => {
              const field = event.target.value;
              const options = field === 'visibility' ? [['public','Listed'],['unlisted','Link-only'],['private','Private']] :
                field === 'status' ? [['active','active'],['quarantined','quarantined']] :
                field === 'site' ? [['both','both sites'],['climb-log','kylies.photos only'],['kylieis-online','kylieis.online only']] : null;
              const current = document.getElementById('bulk-value');
              let next;
              if (options) {
                next = document.createElement('select');
                options.forEach(([value,label]) => { const option = document.createElement('option'); option.value = value; option.textContent = label; next.appendChild(option); });
              } else {
                next = document.createElement('input');
                next.placeholder = field === 'tags' ? 'coast, fog, sunset' : field === 'date' ? 'YYYY-MM-DD' : 'new value';
              }
              next.id = 'bulk-value'; next.setAttribute('aria-label', 'new value');
              current.replaceWith(next);
            });
            document.getElementById('apply-property').addEventListener('click', async () => {
              const ids = selections().filter(input => input.checked).map(input => input.value);
              const field = document.getElementById('bulk-field').value;
              let value = document.getElementById('bulk-value').value;
              if (!ids.length || !field) return alert('Choose a property first.');
              if (field === 'tags') value = JSON.stringify(value.split(',').map(tag => tag.trim()).filter(Boolean));
              if (!confirm('Set ' + field + ' on ' + ids.length + ' photos?')) return;
              const response = await fetch('/api/admin/photos/bulk', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, field, value }) });
              const result = await response.json(); if (!response.ok) return alert(result.error || 'bulk update failed'); location.reload();
            });
            document.addEventListener('click', async (event) => {
              const button = event.target.closest('.delete-photo'); if (!button) return;
                const id = button.dataset.photoId;
                if (!id || !confirm('Permanently delete this uploaded photo? This cannot be undone.')) return;
                button.disabled = true;
                button.textContent = 'deleting…';
                try {
                  const quarantine = await fetch('/api/admin/photos/' + id, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ status: 'quarantined' }),
                  });
                  if (!quarantine.ok) throw new Error('could not quarantine photo');
                  const response = await fetch('/api/admin/photos/' + id + '?confirm=' + encodeURIComponent(id), {
                    method: 'DELETE',
                  });
                  const result = await response.json();
                  if (!response.ok) throw new Error(result.error || 'delete failed');
                  document.querySelector('[data-photo-id="' + CSS.escape(id) + '"]')?.remove();
                } catch (error) {
                  button.disabled = false;
                  button.textContent = 'delete';
                  alert(error instanceof Error ? error.message : 'delete failed');
                }
            });
          `}} />
    </AdminLayout>
  );
});

app.get("/admin/upload", async (c) => {
  const climbOptions = await getClimbOptions(c.env);
  return c.html(
    <AdminLayout title="upload photos">
      <a href="/admin" class="back-link">← back to photos</a>
      <div class="page-title">
        <h1>add photos</h1>
        <p>Select a few photos, choose where they belong, and keep this page open while they upload.</p>
      </div>
      <form id="upload-form" class="upload-panel" enctype="multipart/form-data">
        <div class="upload-field">
          <label for="images">photos</label>
          <input id="images" name="images" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif" multiple required />
          <div class="upload-help">JPEG, PNG, WebP, or HEIC · 20 MB each · uploads run one at a time</div>
        </div>
        <div class="upload-field">
          <label for="destination">visibility</label>
          <select id="destination" name="destination">
            <option value="portfolio">Listed — portfolio, recent photos, and anywhere linked</option>
            <option value="editorial" selected>Link-only — only where linked: posts, trip reports, hikes</option>
            <option value="private">Private — nowhere</option>
          </select>
        </div>
        <div class="upload-field">
          <SiteOptions selected={SITES.map((site) => site.code)} />
        </div>
        <div class="upload-field">
          <label for="title">title (optional)</label>
          <input id="title" name="title" type="text" autocomplete="off" />
          <div class="upload-help">For multiple files, leave blank to use each filename.</div>
        </div>
        <div class="upload-field">
          <label for="date">date (optional)</label>
          <input id="date" name="date" type="date" />
        </div>
        <div class="upload-field">
          <label for="location">location (optional)</label>
          <input id="location" name="location" type="text" autocomplete="off" placeholder="Point Reyes, California" />
        </div>
        <div class="upload-field">
          <label for="tags">tags (optional)</label>
          <input id="tags" name="tags" type="text" autocomplete="off" placeholder="coast, fog, sunset" />
        </div>
        <div class="upload-field">
          <label for="climb-search">hike (optional)</label>
          <input id="climb-search" type="search" autocomplete="off" placeholder="Filter hikes by title, date, or area" />
          <select id="climb-id" name="climbId">
            <option value="">No formal hike assignment</option>
            {climbOptions.map((climb) => <option value={climb.id} data-label={climbLabel(climb).toLocaleLowerCase()}>{climbLabel(climb)}</option>)}
          </select>
          <div class="upload-help">A formal assignment becomes this hike's primary preview.</div>
        </div>
        <button class="upload-submit" type="submit">upload photos</button>
        <div id="upload-queue" class="upload-queue" aria-live="polite"></div>
      </form>
      <script dangerouslySetInnerHTML={{ __html: `
        const form = document.getElementById('upload-form');
        const queue = document.getElementById('upload-queue');
        const submit = form.querySelector('button[type="submit"]');
        let uploading = false;
        const climbSelect = document.getElementById('climb-id');
        ${CLIMB_FILTER_SCRIPT}
        attachClimbFilter(document.getElementById('climb-search'), climbSelect);
        window.addEventListener('beforeunload', (event) => {
          if (uploading) { event.preventDefault(); event.returnValue = ''; }
        });
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          const files = Array.from(document.getElementById('images').files || []);
          if (!files.length) return;
          if (!form.querySelector('input[name="site"]:checked')) {
            queue.innerHTML = '<div class="upload-item error">Choose at least one site.</div>';
            return;
          }
          uploading = true;
          submit.disabled = true;
          queue.innerHTML = '';
          for (const file of files) {
            const row = document.createElement('div');
            row.className = 'upload-item';
            row.textContent = 'uploading ' + file.name + '…';
            queue.appendChild(row);
            const data = new FormData();
            data.set('image', file);
            data.set('destination', document.getElementById('destination').value);
            form.querySelectorAll('input[name="site"]:checked').forEach(input => data.append('site', input.value));
            const title = document.getElementById('title').value.trim();
            if (title && files.length === 1) data.set('title', title);
            for (const name of ['date', 'location', 'tags']) {
              const value = document.getElementById(name).value.trim();
              if (value) data.set(name, value);
            }
            if (climbSelect.value) data.set('climbId', climbSelect.value);
            try {
              const response = await fetch('/api/admin/upload', { method: 'POST', body: data });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'upload failed');
              row.classList.add('success');
              row.innerHTML = (result.duplicate ? 'already exists: ' : 'uploaded: ') +
                '<a href="/admin/photos/' + result.id + '">' + file.name + '</a>';
            } catch (error) {
              row.classList.add('error');
              row.textContent = file.name + ': ' + (error instanceof Error ? error.message : 'upload failed');
            }
          }
          uploading = false;
          submit.disabled = false;
          submit.textContent = 'upload more photos';
        });
      `}} />
    </AdminLayout>
  );
});

// GET /admin/photos/{id} - Photo Detail
app.get("/admin/photos/:id", async (c) => {
  const id = c.req.param("id");
  const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?")
    .bind(id)
    .first<Photo>();

  if (!photo) return c.text("Photo not found", 404);

  const exif = await c.env.DB.prepare("SELECT * FROM photo_exif WHERE photo_id = ?")
    .bind(id)
    .first<Record<string, string | number | null>>();
  const latitude = typeof exif?.gps_latitude === "number" ? exif.gps_latitude : null;
  const longitude = typeof exif?.gps_longitude === "number" ? exif.gps_longitude : null;
  const suggestedLocation = await locationFromExistingPhotos(c.env.DB, latitude, longitude, photo.title || "");
  const mapUrl = latitude != null && longitude != null
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${longitude - 0.15}%2C${latitude - 0.1}%2C${longitude + 0.15}%2C${latitude + 0.1}&layer=mapnik&marker=${latitude}%2C${longitude}`
    : null;
  const [aliases, collections, climbLinks, people, climbOptions, primaryClimb] = await Promise.all([
    c.env.DB.prepare("SELECT alias, kind FROM photo_aliases WHERE photo_id = ? ORDER BY kind, alias").bind(id).all<{ alias: string; kind: string }>(),
    c.env.DB.prepare("SELECT collection_slug FROM photo_collections WHERE photo_id = ? ORDER BY collection_slug").bind(id).all<{ collection_slug: string }>(),
    c.env.DB.prepare("SELECT climb_id FROM photo_climb_links WHERE photo_id = ? ORDER BY climb_id").bind(id).all<{ climb_id: string }>(),
    c.env.DB.prepare("SELECT person_slug FROM photo_people WHERE photo_id = ? ORDER BY person_slug").bind(id).all<{ person_slug: string }>(),
    getClimbOptions(c.env),
    c.env.DB.prepare("SELECT climb_id FROM photo_climb_links WHERE photo_id = ? ORDER BY is_primary DESC LIMIT 1").bind(id).first<{ climb_id: string }>(),
  ]);

  const origin = new URL(c.req.url).origin;
  const standardWidths = [200, 400, 800, 1600];
  const version = imageVersion(photo);

  return c.html(
    <AdminLayout title={photo.title || "untitled photo"}>
      <a href="/admin" class="back-link">← back to photos</a>

      <div class="detail-layout">
        <div>
          <div class="detail-image">
            <img
              src={`${origin}${versionedImagePath(photo.id, version)}`}
              alt={photo.title || "photo"}
            />
          </div>
          <div class="detail-panel replace-panel">
            <h2>replace image</h2>
            <p>
              Swap in a new file. The ID, aliases, and links stay the same. Title, caption, and tags are kept;
              date and location are filled from the new file only if they're blank. The current original is
              discarded, and browsers that already loaded this photo may show the old version until their cache expires.
            </p>
            <form id="replace-form" class="replace-form" enctype="multipart/form-data">
              <input id="replace-file" name="image" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif" required />
              <button class="edit-submit" type="submit">replace image</button>
              <div id="replace-status" class="edit-status" aria-live="polite"></div>
            </form>
            <script dangerouslySetInnerHTML={{ __html: `
              document.getElementById('replace-form').addEventListener('submit', async (event) => {
                event.preventDefault();
                const file = document.getElementById('replace-file').files?.[0];
                if (!file) return;
                if (!confirm('Replace this photo with ' + file.name + '? The current original will be discarded.')) return;
                const button = event.currentTarget.querySelector('button');
                const status = document.getElementById('replace-status');
                button.disabled = true;
                status.classList.remove('saved');
                status.textContent = 'uploading ' + file.name + '…';
                const data = new FormData();
                data.set('image', file);
                try {
                  const response = await fetch('/api/admin/photos/${photo.id}/image', { method: 'PUT', body: data });
                  const result = await response.json();
                  if (!response.ok) throw new Error(result.error || 'replace failed');
                  status.textContent = result.unchanged ? 'That file is already this photo’s image' : 'Replaced — reloading';
                  status.classList.add('saved');
                  if (!result.unchanged) setTimeout(() => location.reload(), 600);
                } catch (error) {
                  status.textContent = error instanceof Error ? error.message : 'replace failed';
                } finally {
                  button.disabled = false;
                }
              });
            `}} />
          </div>
        </div>

        <div class="detail-sidebar">
          <div class="detail-panel">
            <h2>edit metadata</h2>
            <form id="metadata-form" class="edit-form">
              <label>title<input name="title" value={photo.title || ""} /></label>
              <label>
                <span class="ai-caption-row"><span>caption</span><button id="suggest-caption" class="ai-caption-button" type="button">suggest with AI</button></span>
                <textarea id="caption-input" name="caption">{photo.caption || ""}</textarea>
              </label>
              <label>location<input id="location-input" name="location" value={photo.location || ""} /></label>
              {suggestedLocation && suggestedLocation !== photo.location && (
                <div class="location-suggestion">
                  nearest known label: <strong>{suggestedLocation}</strong>
                  <button type="button" onclick={`document.getElementById('location-input').value=${JSON.stringify(suggestedLocation)}`}>use this</button>
                </div>
              )}
              <div class="edit-row">
                <label>date<input name="date" type="date" value={photo.date?.slice(0, 10) || dateInputValue(exif?.date_taken as string | null) || ""} /></label>
                <label>visibility
                  <select name="visibility" aria-describedby="visibility-hint">
                    {VISIBILITIES.map((value) => (
                      <option value={value} selected={photo.visibility === value} data-hint={VISIBILITY_LABELS[value].description}>
                        {VISIBILITY_LABELS[value].label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p id="visibility-hint" class="edit-hint">{VISIBILITY_LABELS[photo.visibility]?.description}</p>
              <label>
                <span class="ai-caption-row"><span>tags</span><button id="suggest-tags" class="ai-caption-button" type="button">suggest with AI</button></span>
                <input id="tags-input" name="tags" value={tagsForInput(photo.tags)} placeholder="coast, fog, sunset" />
              </label>
              <div id="tag-suggestions" class="tag-suggestions" aria-live="polite" hidden></div>
              <label for="climb-search">formal hike</label>
              <input id="climb-search" type="search" autocomplete="off" placeholder="Filter hikes by title, date, or area" />
              <select id="climb-id" name="climbId" data-initial={primaryClimb?.climb_id || ""} aria-label="formal hike">
                <option value="">No formal hike assignment</option>
                {primaryClimb && !climbOptions.some((climb) => climb.id === primaryClimb.climb_id) &&
                  <option value={primaryClimb.climb_id} selected>Current hike {primaryClimb.climb_id} (hike list unavailable)</option>}
                {orderClimbOptions(climbOptions, photo.date).map((climb) => {
                  const sameDay = Boolean(photo.date && climb.date?.slice(0, 10) === photo.date.slice(0, 10));
                  const label = `${sameDay ? "same day · " : ""}${climbLabel(climb)}`;
                  return <option value={climb.id} selected={primaryClimb?.climb_id === climb.id} data-label={label.toLocaleLowerCase()}>{label}</option>;
                })}
              </select>
              <SiteOptions selected={sitesForValue(photo.site)} />
              <div class="edit-row">
                <label>status
                  <select name="status">
                    <option value="active" selected={photo.status === "active"}>active</option>
                    <option value="quarantined" selected={photo.status === "quarantined"}>quarantined</option>
                  </select>
                </label>
              </div>
              <fieldset class="edit-features">
                <legend>features</legend>
                {FEATURE_COLLECTIONS.map((feature) => (
                  <label class="edit-checkbox" title={feature.description}>
                    <input name="feature" type="checkbox" value={feature.slug} checked={collections.results.some((row) => row.collection_slug === feature.slug)} />
                    {" "}{feature.label}
                  </label>
                ))}
                <p class="edit-hint">Shown even when Link-only. Private photos are never shown.</p>
              </fieldset>
              <button class="edit-submit" type="submit">save changes</button>
              <div id="edit-status" class="edit-status" aria-live="polite"></div>
            </form>
            <script dangerouslySetInnerHTML={{ __html: `
              ${CLIMB_FILTER_SCRIPT}
              const climbSelect = document.getElementById('climb-id');
              attachClimbFilter(document.getElementById('climb-search'), climbSelect);
              const metadataForm = document.getElementById('metadata-form');
              metadataForm.elements.visibility.addEventListener('change', (event) => {
                document.getElementById('visibility-hint').textContent = event.target.selectedOptions[0].dataset.hint || '';
              });
              metadataForm.addEventListener('submit', async (event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const button = form.querySelector('button');
                const status = document.getElementById('edit-status');
                button.disabled = true;
                status.classList.remove('saved');
                status.textContent = 'saving…';
                const data = new FormData(form);
                const tags = String(data.get('tags') || '').split(',').map(tag => tag.trim()).filter(Boolean);
                const body = {
                  title: String(data.get('title') || '') || null,
                  caption: String(data.get('caption') || '') || null,
                  location: String(data.get('location') || '') || null,
                  date: String(data.get('date') || '') || null,
                  tags: JSON.stringify(tags),
                  site: data.getAll('site').map(String),
                  status: String(data.get('status')),
                  visibility: String(data.get('visibility')),
                  // Only boxes toggled on this page, so a stale tab never undoes a change made elsewhere.
                  features: Object.fromEntries(
                    [...form.querySelectorAll('input[name="feature"]')]
                      .filter((input) => input.checked !== input.defaultChecked)
                      .map((input) => [input.value, input.checked]),
                  ),
                };
                try {
                  const response = await fetch('/api/admin/photos/${photo.id}', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                  });
                  const result = await response.json();
                  if (!response.ok) throw new Error(result.error || 'save failed');
                  const climbId = String(data.get('climbId') || '');
                  if (climbId !== climbSelect.dataset.initial) {
                    const climbResponse = await fetch('/api/admin/photos/${photo.id}/climb', {
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ climbId: climbId || null }),
                    });
                    if (!climbResponse.ok) {
                      const climbResult = await climbResponse.json();
                      throw new Error(climbResult.error || 'hike assignment failed');
                    }
                    climbSelect.dataset.initial = climbId;
                  }
                  for (const input of form.querySelectorAll('input[name="feature"]')) input.defaultChecked = input.checked;
                  status.textContent = 'Saved';
                  status.classList.add('saved');
                } catch (error) {
                  status.textContent = error instanceof Error ? error.message : 'save failed';
                } finally {
                  button.disabled = false;
                }
              });
              const tagsInput = document.getElementById('tags-input');
              const tagBox = document.getElementById('tag-suggestions');
              const currentTags = () => tagsInput.value.split(',').map(tag => tag.trim()).filter(Boolean);
              const addTag = (tag) => {
                if (!currentTags().some(existing => existing.toLowerCase() === tag)) tagsInput.value = [...currentTags(), tag].join(', ');
              };
              const pruneSuggestions = () => {
                const have = currentTags().map(tag => tag.toLowerCase());
                tagBox.querySelectorAll('.tag-chip').forEach(chip => { if (have.includes(chip.dataset.tag)) chip.remove(); });
                if (!tagBox.querySelector('.tag-chip')) tagBox.hidden = true;
              };
              tagsInput.addEventListener('input', pruneSuggestions);
              tagBox.addEventListener('click', (event) => {
                const chip = event.target.closest('.tag-chip');
                if (chip) addTag(chip.dataset.tag);
                if (event.target.closest('.tag-add-all')) tagBox.querySelectorAll('.tag-chip').forEach(item => addTag(item.dataset.tag));
                pruneSuggestions();
              });
              document.getElementById('suggest-tags').addEventListener('click', async (event) => {
                const button = event.currentTarget;
                const status = document.getElementById('edit-status');
                button.disabled = true;
                status.classList.remove('saved');
                status.textContent = 'looking at the photo…';
                try {
                  const response = await fetch('/api/admin/photos/${photo.id}/tag-suggestions', { method: 'POST' });
                  const result = await response.json();
                  if (!response.ok) throw new Error(result.error || 'tag suggestion failed');
                  const chips = result.tags.map(tag => {
                    const chip = document.createElement('button');
                    chip.type = 'button'; chip.className = 'tag-chip'; chip.dataset.tag = tag;
                    if (!result.known.includes(tag)) chip.classList.add('new');
                    chip.textContent = '+ ' + tag;
                    chip.title = result.known.includes(tag) ? 'used on other photos' : 'new tag';
                    return chip;
                  });
                  const addAll = document.createElement('button');
                  addAll.type = 'button'; addAll.className = 'tag-add-all'; addAll.textContent = 'add all';
                  tagBox.replaceChildren(...chips, addAll);
                  tagBox.hidden = false;
                  pruneSuggestions();
                  status.textContent = 'tap a tag to add it, then save';
                } catch (error) {
                  status.textContent = error instanceof Error ? error.message : 'tag suggestion failed';
                } finally {
                  button.disabled = false;
                }
              });
              document.getElementById('suggest-caption').addEventListener('click', async (event) => {
                const button = event.currentTarget;
                const status = document.getElementById('edit-status');
                button.disabled = true;
                status.classList.remove('saved');
                status.textContent = 'looking at the photo…';
                try {
                  const response = await fetch('/api/admin/photos/${photo.id}/caption-suggestion', { method: 'POST' });
                  const result = await response.json();
                  if (!response.ok) throw new Error(result.error || 'caption suggestion failed');
                  document.getElementById('caption-input').value = result.caption;
                  status.textContent = 'suggestion ready — review it, then save';
                } catch (error) {
                  status.textContent = error instanceof Error ? error.message : 'caption suggestion failed';
                } finally {
                  button.disabled = false;
                }
              });
            `}} />
          </div>

          {exif && (
            <div class="detail-panel">
              <h2>capture profile</h2>
              <div class="exif-grid">
                <div><strong>camera</strong>{[exif.make, exif.model].filter(Boolean).join(" ") || "—"}</div>
                <div><strong>lens</strong>{exif.lens_model || "—"}</div>
                <div><strong>captured</strong>{exif.date_taken || "—"}</div>
                <div><strong>exposure</strong>{exif.aperture ? `ƒ/${exif.aperture}` : "—"}{exif.iso ? ` · ISO ${exif.iso}` : ""}</div>
                <div><strong>focal length</strong>{exif.focal_length ? `${exif.focal_length}mm` : "—"}</div>
                <div><strong>location</strong>{exif.gps_latitude && exif.gps_longitude ? `${Number(exif.gps_latitude).toFixed(4)}, ${Number(exif.gps_longitude).toFixed(4)}` : "—"}</div>
              </div>
              {mapUrl && (
                <>
                  <iframe class="location-map" src={mapUrl} loading="lazy" referrerpolicy="no-referrer" title="Map around photo GPS coordinates" />
                  <p style="font-size: 0.72rem; color: var(--color-text-muted); margin-bottom: 0;">
                    Pan and zoom to find a nearby city, park, or landmark. Map tiles load from OpenStreetMap only in this Access-protected admin view.
                  </p>
                </>
              )}
            </div>
          )}

          <div class="detail-panel">
            <h2>references</h2>
            <div class="reference-group">
              <h3>aliases ({aliases.results.length})</h3>
              {aliases.results.length ? <ul class="reference-list">{aliases.results.map((row) => <li><code>{row.alias}</code> · {row.kind}</li>)}</ul> : <span>none</span>}
            </div>
            <div class="reference-group"><h3>collections ({collections.results.length})</h3>{collections.results.length ? <ul class="reference-list">{collections.results.map((row) => <li>{row.collection_slug}</li>)}</ul> : <span>none</span>}</div>
            <div class="reference-group"><h3>climbs ({climbLinks.results.length})</h3>{climbLinks.results.length ? <ul class="reference-list">{climbLinks.results.map((row) => <li><code>{row.climb_id}</code></li>)}</ul> : <span>none</span>}</div>
            <div class="reference-group"><h3>people ({people.results.length})</h3>{people.results.length ? <ul class="reference-list">{people.results.map((row) => <li>{row.person_slug}</li>)}</ul> : <span>none</span>}</div>
            {(collections.results.length > 0 || climbLinks.results.length > 0 || people.results.length > 0) && (
              <div class="reference-actions">
                <button id="unlink-non-alias" type="button">unlink collections, climbs & people</button>
              </div>
            )}
            {aliases.results.length > 0 && (
              <div class="alias-confirm">
                <label>Aliases may be published. Type <code>{photo.id}</code> to remove them.</label>
                <input id="alias-confirm-id" autocomplete="off" />
                <button id="remove-aliases" type="button">remove all aliases</button>
              </div>
            )}
            <div id="reference-status" class="edit-status" aria-live="polite"></div>
            <script dangerouslySetInnerHTML={{ __html: `
              const referenceStatus = document.getElementById('reference-status');
              async function removeReferences(type, confirmation) {
                const params = new URLSearchParams({ type, confirm: confirmation });
                const response = await fetch('/api/admin/photos/${photo.id}/references?' + params, { method: 'DELETE' });
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || 'unlink failed');
                referenceStatus.textContent = 'references removed; reload to review';
              }
              document.getElementById('unlink-non-alias')?.addEventListener('click', async () => {
                if (!confirm('Unlink this photo from collections, climbs, and people?')) return;
                try { await removeReferences('non-alias', '${photo.id}'); } catch (error) { referenceStatus.textContent = error.message; }
              });
              document.getElementById('remove-aliases')?.addEventListener('click', async () => {
                const confirmation = document.getElementById('alias-confirm-id').value;
                try { await removeReferences('aliases', confirmation); } catch (error) { referenceStatus.textContent = error.message; }
              });
            `}} />
          </div>

          <div class="detail-panel">
            <h2>metadata</h2>
            <table class="meta-table">
              <tbody>
                <tr><td>id</td><td><code>{photo.id}</code></td></tr>
                <tr><td>title</td><td>{photo.title || "—"}</td></tr>
                <tr><td>location</td><td>{photo.location || "—"}</td></tr>
                <tr><td>date</td><td>{photo.date || "—"}</td></tr>
                <tr><td>dimensions</td><td>{photo.width && photo.height ? `${photo.width}x${photo.height}` : "—"}</td></tr>
                <tr><td>format</td><td>{photo.format}</td></tr>
                <tr><td>size</td><td>{photo.size_bytes ? `${(photo.size_bytes / 1024 / 1024).toFixed(2)} MB` : "—"}</td></tr>
                <tr><td>site</td><td>{siteLabel(photo.site)}</td></tr>
                <tr><td>source</td><td>{photo.source || "—"}</td></tr>
                <tr><td>tags</td><td>{photo.tags || "—"}</td></tr>
                <tr><td>blurhash</td><td><code style="font-size: 0.7rem;">{photo.blurhash || "—"}</code></td></tr>
                <tr><td>created</td><td>{photo.created_at}</td></tr>
                <tr><td>updated</td><td>{photo.updated_at}</td></tr>
              </tbody>
            </table>
          </div>

          <div class="detail-panel">
            <h2>all sizes</h2>
            <div class="sizes-grid">
              {standardWidths.map((w) => (
                <div class="size-item" key={w}>
                  <img
                    src={`${origin}${versionedImagePath(photo.id, version, w)}`}
                    alt={`${w}px`}
                    loading="lazy"
                  />
                  <code>{w}px</code>
                  <button
                    type="button"
                    onclick={`navigator.clipboard.writeText('${origin}${versionedImagePath(photo.id, version, w)}'); this.textContent='copied!'; setTimeout(() => this.textContent='copy url', 1000);`}
                  >
                    copy url
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div class="detail-panel">
            <h2>original</h2>
            <div class="size-item">
              <button
                type="button"
                onclick={`navigator.clipboard.writeText('${origin}${versionedImagePath(photo.id, version)}'); this.textContent='copied!'; setTimeout(() => this.textContent='copy original url', 1000);`}
              >
                copy original url
              </button>
            </div>
          </div>
        </div>
      </div>
    </AdminLayout>
  );
});

// ============ ADMIN API ROUTES ============

app.patch("/api/admin/photos/bulk", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { ids?: unknown; action?: unknown; field?: unknown; value?: unknown };
  const ids = Array.isArray(body.ids)
    ? [...new Set(body.ids.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
  if (ids.length === 0 || ids.length > 100) return c.json({ error: "Select between 1 and 100 photos" }, 400);
  if (typeof body.field === "string") {
    // Status changes go through the activate and quarantine actions, which recompute membership.
    const fields = new Set(["title", "caption", "location", "date", "tags", "site", "visibility"]);
    if (!fields.has(body.field)) return c.json({ error: "Invalid property" }, 400);
    if (body.value !== null && typeof body.value !== "string") return c.json({ error: "Property value must be text" }, 400);
    let value: string | null = body.value;
    if (typeof value === "string" && value.length > 2000) return c.json({ error: "Property value is too long" }, 400);
    if (body.field === "visibility" && !VISIBILITIES.includes(value as Visibility)) return c.json({ error: "Invalid visibility" }, 400);
    if (body.field === "site") {
      value = parseSite(value);
      if (!value) return c.json({ error: "Invalid site" }, 400);
    }
    for (let offset = 0; offset < ids.length; offset += 25) {
      const chunk = ids.slice(offset, offset + 25);
      let statements: D1PreparedStatement[];
      if (body.field === "visibility" || body.field === "site") {
        const placeholders = chunk.map(() => "?").join(", ");
        const { results } = await c.env.DB.prepare(`SELECT id, visibility, site, status FROM photos WHERE id IN (${placeholders})`)
          .bind(...chunk).all<{ id: string; visibility: Visibility; site: string | null; status: string }>();
        statements = results.flatMap((photo) => {
          const visibility = body.field === "visibility" ? (value as Visibility) : photo.visibility;
          const site = body.field === "site" ? value : photo.site;
          const publication = publicationFor(visibility, site, photo.status);
          const update = body.field === "visibility"
            ? c.env.DB.prepare("UPDATE photos SET visibility = ?, exclude = ?, updated_at = datetime('now') WHERE id = ?")
              .bind(visibility, publication.exclude, photo.id)
            : c.env.DB.prepare("UPDATE photos SET site = ?, updated_at = datetime('now') WHERE id = ?").bind(site, photo.id);
          return [update, ...collectionStatements(c.env.DB, photo.id, publication.collection)];
        });
      } else {
        statements = chunk.map((id) =>
          c.env.DB.prepare(`UPDATE photos SET ${body.field} = ?, updated_at = datetime('now') WHERE id = ?`).bind(value, id),
        );
      }
      if (statements.length > 0) await c.env.DB.batch(statements);
    }
    return c.json({ updated: ids.length, field: body.field });
  }
  const action = typeof body.action === "string" ? body.action : "";
  if (!["portfolio", "editorial", "private", "activate", "quarantine"].includes(action)) {
    return c.json({ error: "Invalid bulk action" }, 400);
  }

  for (let offset = 0; offset < ids.length; offset += 25) {
    const chunk = ids.slice(offset, offset + 25);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await c.env.DB.prepare(`SELECT id, visibility, site FROM photos WHERE id IN (${placeholders})`)
      .bind(...chunk).all<{ id: string; visibility: Visibility; site: string | null }>();
    const statements: D1PreparedStatement[] = [];
    for (const photo of results) {
      if (action === "quarantine") {
        statements.push(c.env.DB.prepare("UPDATE photos SET status = 'quarantined', updated_at = datetime('now') WHERE id = ?").bind(photo.id));
        continue;
      }
      // Activating or publishing makes the photo active, so its managed collection is recomputed.
      const visibility = action === "activate" ? photo.visibility : PUBLICATIONS[action as PublicationAction].visibility;
      const publication = publicationFor(visibility, photo.site);
      statements.push(
        c.env.DB.prepare("UPDATE photos SET visibility = ?, exclude = ?, status = 'active', updated_at = datetime('now') WHERE id = ?")
          .bind(publication.visibility, publication.exclude, photo.id),
        ...collectionStatements(c.env.DB, photo.id, publication.collection),
      );
    }
    if (statements.length > 0) await c.env.DB.batch(statements);
  }

  return c.json({ updated: ids.length, action });
});

// PATCH /api/admin/photos/{id} - Edit metadata
app.patch("/api/admin/photos/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));

  const current = await c.env.DB.prepare("SELECT visibility, site, status, exclude FROM photos WHERE id = ?")
    .bind(id)
    .first<{ visibility: Visibility; site: string | null; status: string; exclude: number }>();
  if (!current) return c.json({ error: "Photo not found" }, 404);

  // `exclude` always follows visibility; it is not editable on its own. An admin page from before
  // that change still sends the old hide checkbox; refuse a toggle rather than silently ignore it.
  if ("exclude" in body && Number(Boolean(body.exclude)) !== current.exclude) {
    return c.json({ error: "Reload this page: hiding a photo is now the Link-only visibility" }, 409);
  }
  delete body.exclude;
  if ("visibility" in body && !VISIBILITIES.includes(body.visibility)) return c.json({ error: "Invalid visibility" }, 400);
  if ("status" in body && !["active", "quarantined"].includes(body.status)) return c.json({ error: "Invalid status" }, 400);
  if ("site" in body) {
    const site = parseSite(body.site);
    if (!site) return c.json({ error: "Choose at least one site" }, 400);
    body.site = site;
  }
  const visibility: Visibility = body.visibility ?? current.visibility;
  const site: string | null = "site" in body ? body.site : current.site;
  const status: string = body.status ?? current.status;

  const { results: memberships } = await c.env.DB.prepare("SELECT collection_slug FROM photo_collections WHERE photo_id = ?")
    .bind(id).all<{ collection_slug: string }>();
  const plan = planPublication(
    current,
    { visibility, site, status },
    new Set(memberships.map(({ collection_slug }) => collection_slug)),
    body.features && typeof body.features === "object" ? body.features : undefined,
  );
  if (plan.error) return c.json({ error: plan.error }, 400);
  let collectionChange: D1PreparedStatement[] = [];
  if (plan.publication) {
    body.exclude = plan.publication.exclude;
    collectionChange = collectionStatements(c.env.DB, id, plan.publication.collection);
  }
  // Only changed features are written, because turning one off records an opt-out.
  const featureChange = plan.features.flatMap(({ slug, on }) => featureStatements(c.env.DB, id, slug, on));

  const allowedFields = [
    "title", "location", "date", "tags", "site", "exclude", "caption",
    "status", "visibility",
  ];
  const setClauses: string[] = [];
  const values: (string | number | null)[] = [];

  for (const field of allowedFields) {
    if (field in body) {
      const value = body[field];
      setClauses.push(`${field} = ?`);
      values.push(field === "exclude" ? Number(value) : value === null ? null : String(value));
    }
  }

  if (setClauses.length === 0 && featureChange.length === 0) {
    return c.json({ error: "No valid fields to update" }, 400);
  }

  setClauses.push("updated_at = datetime('now')");
  values.push(id); // For WHERE clause

  const sql = `UPDATE photos SET ${setClauses.join(", ")} WHERE id = ?`;

  try {
    const [update] = await c.env.DB.batch([c.env.DB.prepare(sql).bind(...values), ...collectionChange, ...featureChange]);
    if (update.meta.changes !== 1) {
      return c.json({ error: "Photo not found" }, 404);
    }
    const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?")
      .bind(id)
      .first<Photo>();
    return c.json(photo);
  } catch (error) {
    return c.json({ error: "Update failed" }, 500);
  }
});

const VISION_MODEL = "@cf/moondream/moondream3.1-9B-A2B";

async function visionImageDataUrl(env: Env, ctx: ExecutionContext, photo: Photo): Promise<string | null> {
  const transformKey = `${photo.r2_key}/w800.webp`;
  const image = await env.PHOTOS_BUCKET.get(transformKey)
    || await getOrCreateTransform(env, ctx, photo, 800, transformKey);
  if (!image) return null;
  const bytes = new Uint8Array(await image.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return `data:image/webp;base64,${btoa(binary)}`;
}

app.post("/api/admin/photos/:id/tag-suggestions", async (c) => {
  const id = c.req.param("id");
  const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first<Photo>();
  if (!photo) return c.json({ error: "Photo not found" }, 404);

  const image = await visionImageDataUrl(c.env, c.executionCtx, photo);
  if (!image) return c.json({ error: "Could not prepare image for tagging" }, 409);

  const vocabulary = await c.env.DB.prepare(`
    SELECT lower(trim(tag.value)) AS tag, COUNT(*) AS uses
    FROM photos, json_each(photos.tags) AS tag
    WHERE json_valid(photos.tags) AND tag.type = 'text' AND trim(tag.value) != ''
    GROUP BY lower(trim(tag.value))
    ORDER BY uses DESC, tag
    LIMIT 500
  `).all<{ tag: string; uses: number }>();
  // The library vocabulary includes names and fragments, so it only shapes
  // the answer after the fact rather than being offered to the model.
  const known = vocabulary.results.map(({ tag }) => tag);
  const existing = parseTags(photo.tags);
  const prompt = [
    `List ${MAX_TAG_SUGGESTIONS} short tags for this outdoor photo, as a comma-separated list.`,
    "Each tag is one to three lowercase words describing what is clearly visible: terrain, landform, water, season, weather, light, or activity.",
    "Do not name specific places or people. No hashtags, no sentences.",
    photo.title ? `Photo title: ${photo.title}` : "",
    photo.location ? `Known location: ${photo.location}` : "",
    existing.length ? `Already tagged: ${existing.join(", ")}` : "",
    "Return only the list.",
  ].filter(Boolean).join("\n");

  const result = await c.env.AI.run(VISION_MODEL, {
    task: "query",
    image,
    question: prompt,
    reasoning: false,
    temperature: 0.2,
    max_tokens: 64,
  });
  const raw = "answer" in result && typeof result.answer === "string" ? result.answer : "";
  const tags = parseTagSuggestions(raw, known, existing);
  if (tags.length === 0) return c.json({ error: "AI returned no usable tags" }, 502);
  return c.json({ tags, known: tags.filter((tag) => known.includes(tag)), model: VISION_MODEL });
});

app.post("/api/admin/photos/:id/caption-suggestion", async (c) => {
  const id = c.req.param("id");
  const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?")
    .bind(id)
    .first<Photo>();
  if (!photo) return c.json({ error: "Photo not found" }, 404);

  const image = await visionImageDataUrl(c.env, c.executionCtx, photo);
  if (!image) return c.json({ error: "Could not prepare image for captioning" }, 409);
  const examples = await c.env.DB.prepare(`
    SELECT title FROM photos
    WHERE title IS NOT NULL AND trim(title) != ''
    ORDER BY date DESC, created_at DESC
    LIMIT 16
  `).all<{ title: string }>();
  const prompt = [
    "Write one understated, specific outdoor photo caption in Kylie's existing title style.",
    "Use 3 to 9 words. Sentence case. No hashtags, emoji, quotation marks, or final period.",
    "Do not invent a place, person, weather condition, or activity that is not visibly certain.",
    photo.title ? `Current title: ${photo.title}` : "",
    photo.location ? `Known location: ${photo.location}` : "",
    `Style examples: ${examples.results.map(({ title }) => title).join("; ")}`,
    "Return only the caption.",
  ].filter(Boolean).join("\n");

  const result = await c.env.AI.run(VISION_MODEL, {
    task: "query",
    image,
    question: prompt,
    reasoning: false,
    temperature: 0.25,
    max_tokens: 48,
  });
  const raw = "answer" in result && typeof result.answer === "string" ? result.answer : "";
  const caption = raw.trim().replace(/^['"]|['"]$/g, "").replace(/\.$/, "").slice(0, 200);
  if (!caption) return c.json({ error: "AI returned no caption" }, 502);
  return c.json({ caption, model: VISION_MODEL });
});

app.put("/api/admin/photos/:id/climb", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({})) as { climbId?: unknown };
  const climbId = typeof body.climbId === "string" && body.climbId.trim() ? body.climbId.trim() : null;
  const photo = await c.env.DB.prepare("SELECT id, status FROM photos WHERE id = ?").bind(id).first<{ id: string; status: string }>();
  if (!photo) return c.json({ error: "Photo not found" }, 404);
  if (photo.status !== "active") return c.json({ error: "Only active photos can be mapped" }, 409);
  try {
    await setPrimaryClimb(c.env.DB, id, climbId);
    return c.json({ photoId: id, climbId });
  } catch (error) {
    console.error("Failed to update hike assignment:", error);
    return c.json({ error: "Hike assignment failed" }, 409);
  }
});

app.delete("/api/admin/photos/:id/references", async (c) => {
  const id = c.req.param("id");
  if (c.req.query("confirm") !== id) return c.json({ error: "Confirmation must match the photo ID" }, 400);
  const photo = await c.env.DB.prepare("SELECT id FROM photos WHERE id = ?").bind(id).first();
  if (!photo) return c.json({ error: "Photo not found" }, 404);

  const type = c.req.query("type");
  if (type === "non-alias") {
    const results = await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM photo_collections WHERE photo_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM photo_climb_links WHERE photo_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM photo_people WHERE photo_id = ?").bind(id),
    ]);
    return c.json({ removed: "non-alias", changes: results.reduce((sum, result) => sum + (result.meta.changes || 0), 0) });
  }
  if (type === "aliases") {
    const result = await c.env.DB.prepare("DELETE FROM photo_aliases WHERE photo_id = ?").bind(id).run();
    return c.json({ removed: "aliases", changes: result.meta.changes || 0 });
  }
  return c.json({ error: "type must be non-alias or aliases" }, 400);
});

// DELETE /api/admin/photos/{id} - Delete photo
app.delete("/api/admin/photos/:id", async (c) => {
  const id = c.req.param("id");
  const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?")
    .bind(id)
    .first<Photo>();

  if (!photo) return c.json({ error: "Photo not found" }, 404);

  if (c.req.query("confirm") !== id) {
    return c.json({ error: "Deletion requires confirm=<photo-id>" }, 400);
  }

  if (photo.status !== "quarantined") {
    return c.json({ error: "Photo must be quarantined before deletion" }, 409);
  }

  const references = await c.env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM photo_aliases WHERE photo_id = ?) +
      (SELECT COUNT(*) FROM photo_climb_links WHERE photo_id = ?) +
      (SELECT COUNT(*) FROM photo_people WHERE photo_id = ?) AS total
  `).bind(id, id, id).first<{ total: number }>();

  if ((references?.total || 0) > 0) {
    return c.json({ error: "Photo is still referenced", references: references?.total }, 409);
  }

  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await c.env.PHOTOS_BUCKET.list({ prefix: `${photo.r2_key}/`, cursor });
    keys.push(...listed.objects.map((object) => object.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  try {
    for (let index = 0; index < keys.length; index += 1000) {
      await c.env.PHOTOS_BUCKET.delete(keys.slice(index, index + 1000));
    }
    const remaining = await c.env.PHOTOS_BUCKET.list({ prefix: `${photo.r2_key}/`, limit: 1 });
    if (remaining.objects.length > 0) return c.json({ error: "R2 deletion verification failed" }, 502);
  } catch {
    return c.json({ error: "R2 deletion failed; photo remains quarantined" }, 502);
  }

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM photo_collections WHERE photo_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM photos WHERE id = ?").bind(id),
  ]);

  return c.json({ deleted: true, id, objects: keys.length });
});

// POST /api/admin/resize - Custom resize
app.post("/api/admin/resize", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { photoId, width } = body;

  if (!photoId || !width) {
    return c.json({ error: "photoId and width required" }, 400);
  }

  const w = parseInt(width, 10);
  if (Number.isNaN(w) || w < 1 || w > MAX_CUSTOM_WIDTH) {
    return c.json({ error: `width must be between 1 and ${MAX_CUSTOM_WIDTH}` }, 400);
  }

  const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?")
    .bind(photoId)
    .first<Photo>();

  if (!photo) return c.json({ error: "Photo not found" }, 404);
  if (photo.status !== "active") {
    return c.json({ error: "Photo is not active" }, 409);
  }

  const r2Key = `${photo.r2_key}/w${w}.webp`;

  // Check if already exists
  const existing = await c.env.PHOTOS_BUCKET.get(r2Key);
  if (existing) {
    const origin = new URL(c.req.url).origin;
    return c.json({ url: `${origin}/img/${photoId}?w=${w}`, cached: true, width: w });
  }

  const transformed = await getOrCreateTransform(c.env, c.executionCtx, photo, w, r2Key);
  if (!transformed) return c.json({ error: "Transform failed or photo became inactive" }, 409);

  const origin = new URL(c.req.url).origin;
  return c.json({ url: `${origin}/img/${photoId}?w=${w}`, cached: false, width: w });
});

// POST /api/admin/upload - Upload new photo
app.post("/api/admin/upload", async (c) => {
  const formData = await c.req.formData();
  const file = formData.get("image") as File | null;
  const requestedTitle = formData.get("title") as string | null;
  const location = formData.get("location") as string | null;
  const date = formData.get("date") as string | null;
  const siteValues = formData.getAll("site");
  const site = siteValues.length ? parseSite(siteValues) : "both";
  if (!site) return c.json({ error: "Choose at least one valid site" }, 400);
  const tags = formData.get("tags") as string | null;
  const destination = (formData.get("destination") as string | null) || "editorial";
  const climbId = (formData.get("climbId") as string | null)?.trim() || null;

  if (!file) {
    return c.json({ error: "image file required" }, 400);
  }

  // Validate file type
  const allowedTypes = Object.keys(UPLOAD_TYPES);
  if (!allowedTypes.includes(file.type)) {
    return c.json({ error: "Only JPEG, PNG, WebP, HEIC, or HEIF allowed" }, 400);
  }

  // The Worker cannot generate previews for originals above the Images input
  // limit; the local importer creates a transform source for those.
  if (exceedsImagesInputLimit(file.size)) {
    return c.json({
      error: `File too large (max ${IMAGES_INPUT_LIMIT_BYTES / 1_000_000} MB). Import larger originals with the local importer.`,
    }, 400);
  }

  if (!Object.hasOwn(PUBLICATIONS, destination)) return c.json({ error: "Invalid destination" }, 400);
  const publication = publicationFor(PUBLICATIONS[destination as PublicationAction].visibility, site);

  // Generate ID and determine format from MIME type
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const format = UPLOAD_TYPES[file.type];
  const r2Key = `photos/${id}`;

  // Upload original to R2
  const arrayBuffer = await file.arrayBuffer();
  const profile = await profilePhoto(arrayBuffer);
  const effectiveDate = date || dateInputValue(profile?.dateTaken ?? null);
  const effectiveLocation = location || await locationFromExistingPhotos(
    c.env.DB, profile?.latitude, profile?.longitude, file.name
  );
  const hashBytes = await crypto.subtle.digest("SHA-256", arrayBuffer);
  const sha256 = Array.from(new Uint8Array(hashBytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const duplicate = await c.env.DB.prepare("SELECT id FROM photos WHERE sha256 = ? LIMIT 1")
    .bind(sha256)
    .first<{ id: string }>();
  if (duplicate) {
    if (climbId) await setPrimaryClimb(c.env.DB, duplicate.id, climbId);
    return c.json({
      id: duplicate.id,
      url: `${new URL(c.req.url).origin}/img/${duplicate.id}`,
      duplicate: true,
    });
  }
  await c.env.PHOTOS_BUCKET.put(`${r2Key}/original.${format}`, arrayBuffer, {
    httpMetadata: { contentType: file.type },
  });

  // Try to get dimensions from the Images binding
  let width: number | null = null;
  let height: number | null = null;
  try {
    const stream = file.stream() as ReadableStream<Uint8Array>;
    const info = await c.env.IMAGES.info(stream);
    if ("width" in info && "height" in info) {
      width = info.width || null;
      height = info.height || null;
    }
  } catch {
    // Dimensions extraction failed, leave as null
  }

  // Insert into D1 using parameterized query
  const sql = `
    INSERT INTO photos (
      id, r2_key, title, location, date, width, height, format,
      site, source, tags, exclude, status, visibility, size_bytes, sha256, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
  `;

  try {
    await c.env.DB.prepare(sql)
      .bind(
        id,
        r2Key,
        requestedTitle?.trim() || file.name.replace(/\.[^.]+$/, ""),
        effectiveLocation,
        effectiveDate,
        width,
        height,
        format,
        site,
        "upload",
        tags ?? "[]",
        publication.exclude,
        "active",
        publication.visibility,
        file.size,
        sha256
      )
      .run();
    if (publication.collection) {
      await c.env.DB.prepare("INSERT INTO photo_collections (photo_id, collection_slug) VALUES (?, ?)")
        .bind(id, publication.collection)
        .run();
    }
    if (profile) await exifStatement(c.env.DB, id, profile).run();
    if (climbId) await setPrimaryClimb(c.env.DB, id, climbId);
  } catch (error) {
    // Clean up R2 if DB insert fails
    await c.env.PHOTOS_BUCKET.delete(`${r2Key}/original.${format}`);
    await c.env.DB.prepare("DELETE FROM photos WHERE id = ?").bind(id).run();
    return c.json({ error: "Database insert failed" }, 500);
  }

  const created = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first<Photo>();
  if (!created) return c.json({ error: "Photo metadata missing after upload" }, 500);
  const transform = await getOrCreateTransform(c.env, c.executionCtx, created, 800, `${r2Key}/w800.webp`);
  if (!transform) return c.json({ error: "Photo saved but preview generation failed", id }, 500);

  return c.json({
    id,
    url: `${new URL(c.req.url).origin}/img/${id}`,
    title: created.title,
    width,
    height,
    duplicate: false,
    destination,
    climbId,
    profile,
  });
});

function exifStatement(db: D1Database, id: string, profile: PhotoProfile): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO photo_exif (
      photo_id, make, model, lens_model, focal_length, aperture,
      exposure_time, iso, exposure_compensation, date_taken,
      gps_latitude, gps_longitude, gps_altitude, software,
      orientation, color_space
      , image_description, artist, copyright
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id, profile.make, profile.model, profile.lensModel, profile.focalLength,
    profile.aperture, profile.exposureTime, profile.iso,
    profile.exposureCompensation, profile.dateTaken, profile.latitude,
    profile.longitude, profile.altitude, profile.software,
    profile.orientation, profile.colorSpace, profile.imageDescription,
    profile.artist, profile.copyright
  );
}

async function deleteStaleObjects(bucket: R2Bucket, r2Key: string, keepKey: string): Promise<number> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: `${r2Key}/`, cursor });
    keys.push(...listed.objects.map((object) => object.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  const stale = staleObjectKeys(keys, r2Key, keepKey);
  for (let index = 0; index < stale.length; index += 1000) {
    await bucket.delete(stale.slice(index, index + 1000));
  }
  const remaining = await bucket.list({ prefix: `${r2Key}/` });
  if (staleObjectKeys(remaining.objects.map((object) => object.key), r2Key, keepKey).length > 0) {
    throw new Error("stale objects remain after deletion");
  }
  return stale.length;
}

// PUT /api/admin/photos/{id}/image - Replace the image file, keeping the photo's identity
app.put("/api/admin/photos/:id/image", async (c) => {
  const id = c.req.param("id");
  const photo = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first<Photo>();
  if (!photo) return c.json({ error: "Photo not found" }, 404);

  const formData = await c.req.formData().catch(() => null);
  const file = formData?.get("image");
  if (!(file instanceof File)) return c.json({ error: "image file required" }, 400);
  if (!Object.hasOwn(UPLOAD_TYPES, file.type)) {
    return c.json({ error: "Only JPEG, PNG, WebP, HEIC, or HEIF allowed" }, 400);
  }
  if (exceedsImagesInputLimit(file.size)) {
    return c.json({
      error: `File too large (max ${IMAGES_INPUT_LIMIT_BYTES / 1_000_000} MB). Import larger originals with the local importer.`,
    }, 400);
  }

  const arrayBuffer = await file.arrayBuffer();
  const hashBytes = await crypto.subtle.digest("SHA-256", arrayBuffer);
  const sha256 = Array.from(new Uint8Array(hashBytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const format = UPLOAD_TYPES[file.type];
  const newOriginalKey = originalKey(photo.r2_key, format);

  // Same bytes as the current image: nothing to replace, but finish any cleanup
  // a previous attempt left behind so retrying is always safe.
  if (sha256 === photo.sha256 && format === photo.format) {
    try {
      await deleteStaleObjects(c.env.PHOTOS_BUCKET, photo.r2_key, newOriginalKey);
    } catch {
      return c.json({ error: "Image is unchanged, but leftover objects could not be cleaned up; retry" }, 502);
    }
    return c.json({ id, unchanged: true, version: imageVersion(photo) });
  }

  const duplicate = await c.env.DB.prepare("SELECT id FROM photos WHERE sha256 = ? AND id != ? LIMIT 1")
    .bind(sha256, id)
    .first<{ id: string }>();
  if (duplicate) {
    return c.json({ error: `This file already belongs to photo ${duplicate.id}`, duplicateId: duplicate.id }, 409);
  }

  const profile = await profilePhoto(arrayBuffer);
  let width: number | null = null;
  let height: number | null = null;
  try {
    const info = await c.env.IMAGES.info(file.stream() as ReadableStream<Uint8Array>);
    if ("width" in info && "height" in info) {
      width = info.width || null;
      height = info.height || null;
    }
  } catch {
    // Dimensions extraction failed, leave as null
  }
  const exifDate = dateInputValue(profile?.dateTaken ?? null);
  const exifLocation = photo.location?.trim()
    ? null
    : await locationFromExistingPhotos(c.env.DB, profile?.latitude, profile?.longitude, file.name);

  try {
    await c.env.PHOTOS_BUCKET.put(newOriginalKey, arrayBuffer, { httpMetadata: { contentType: file.type } });
  } catch {
    return c.json({ error: "Could not store the new image; the current image is unchanged" }, 502);
  }

  // Values derived from the old bytes (blurhash, accent color, the migration
  // source URL used as a transform repair input) no longer describe the image.
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(`
        UPDATE photos SET
          format = ?, width = ?, height = ?, size_bytes = ?, sha256 = ?,
          blurhash = NULL, accent_color = NULL, source_url = NULL,
          date = CASE WHEN date IS NULL OR trim(date) = '' THEN ? ELSE date END,
          location = CASE WHEN location IS NULL OR trim(location) = '' THEN ? ELSE location END,
          updated_at = datetime('now')
        WHERE id = ?
      `).bind(format, width, height, file.size, sha256, exifDate, exifLocation, id),
      c.env.DB.prepare("DELETE FROM photo_exif WHERE photo_id = ?").bind(id),
      ...(profile ? [exifStatement(c.env.DB, id, profile)] : []),
    ]);
  } catch (error) {
    console.error("Failed to record replaced image:", error);
    // A different format wrote to a new key, so the old image is still intact.
    if (format !== photo.format) {
      await c.env.PHOTOS_BUCKET.delete(newOriginalKey).catch(() => {});
      return c.json({ error: "Metadata update failed; the current image is unchanged" }, 500);
    }
    return c.json({ error: "New image stored but metadata update failed; retry with the same file" }, 500);
  }

  let removed: number;
  try {
    removed = await deleteStaleObjects(c.env.PHOTOS_BUCKET, photo.r2_key, newOriginalKey);
  } catch (error) {
    console.error("Failed to remove stale objects after replace:", error);
    return c.json({ error: "Image replaced, but old previews could not be removed; retry with the same file", id }, 502);
  }

  const updated = await c.env.DB.prepare("SELECT * FROM photos WHERE id = ?").bind(id).first<Photo>();
  if (!updated) return c.json({ error: "Photo metadata missing after replace" }, 500);
  const version = imageVersion(updated);
  const origin = new URL(c.req.url).origin;
  const preview = updated.status === "active"
    ? await getOrCreateTransform(c.env, c.executionCtx, updated, 800, `${updated.r2_key}/w800.webp`)
    : null;

  return c.json({
    id,
    unchanged: false,
    version,
    url: `${origin}${versionedImagePath(id, version)}`,
    previewUrl: `${origin}${versionedImagePath(id, version, 800)}`,
    previewReady: Boolean(preview),
    width,
    height,
    format,
    sizeBytes: file.size,
    removedObjects: removed,
    profile,
  });
});

// ============ IMAGE TRANSFORM HELPERS ============

const TRANSFORM_FORMATS = {
  webp: { extension: "webp", contentType: "image/webp" },
  jpeg: { extension: "jpg", contentType: "image/jpeg" },
} as const;
type TransformFormat = keyof typeof TRANSFORM_FORMATS;
type TransformContentType = (typeof TRANSFORM_FORMATS)[TransformFormat]["contentType"];

async function getOrCreateTransform(
  env: Env,
  ctx: ExecutionContext,
  photo: Photo,
  width: number,
  targetKey: string,
  contentType: TransformContentType = "image/webp"
): Promise<R2ObjectBody | null> {
  const cacheKey = targetKey;

  const existing = inFlightTransforms.get(cacheKey);
  if (existing) return existing;

  const transformPromise = (async (): Promise<R2ObjectBody | null> => {
    try {
      if (!(await isPhotoActive(env.DB, photo.id))) return null;

      const sourceKey = transformSourceKey(photo.r2_key);
      const [original, transformSource] = await Promise.all([
        env.PHOTOS_BUCKET.head(originalKey(photo.r2_key, photo.format)),
        env.PHOTOS_BUCKET.head(sourceKey),
      ]);
      if (!original) return null;

      const transform = async (input: ReadableStream): Promise<ArrayBuffer> => {
        const transformed = await env.IMAGES.input(input)
          .transform({ width, fit: "scale-down" })
          .output({ format: contentType, quality: 85 });
        return transformed.response().arrayBuffer();
      };

      const openInput = async (input: TransformInput): Promise<ReadableStream | null> => {
        if (input === "original") return (await env.PHOTOS_BUCKET.get(original.key))?.body ?? null;
        if (input === "transform-source") return (await env.PHOTOS_BUCKET.get(sourceKey))?.body ?? null;
        if (input === "source-url" && photo.source_url) {
          // Some migrated originals are malformed or much larger than their
          // metadata indicates. Their retained source URL is a repair input;
          // the generated WebP is still written to canonical R2.
          const sourceUrl = new URL(photo.source_url);
          if (!["http:", "https:"].includes(sourceUrl.protocol)) return null;
          const source = await fetch(sourceUrl, { headers: { Accept: "image/*" } });
          if (source.ok) return source.body;
          await source.body?.cancel();
          return null;
        }
        return null;
      };

      const inputs = transformInputs({
        originalSize: original.size,
        hasTransformSource: transformSource !== null,
        hasSourceUrl: Boolean(photo.source_url),
      });
      let transformedBuffer: ArrayBuffer | null = null;
      for (const input of inputs) {
        let stream: ReadableStream | null = null;
        try {
          stream = await openInput(input);
          if (!stream) continue;
          transformedBuffer = await transform(stream);
          break;
        } catch (error) {
          await stream?.cancel().catch(() => {});
          console.error(JSON.stringify({
            event: "transform_input_failed",
            photoId: photo.id,
            width,
            input,
            originalBytes: original.size,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      }
      if (!transformedBuffer) {
        console.error(JSON.stringify({
          event: "transform_unavailable",
          photoId: photo.id,
          width,
          inputs,
          originalBytes: original.size,
          reason: exceedsImagesInputLimit(original.size) && !transformSource
            ? "original exceeds Images input limit and has no transform source"
            : "every transform input failed",
        }));
        return null;
      }

      await env.PHOTOS_BUCKET.put(targetKey, transformedBuffer, {
        httpMetadata: { contentType },
      });

      // A replace can swap the original while this transform runs; drop output
      // rendered from bytes that are no longer the photo's original.
      const [stillActive, currentOriginal] = await Promise.all([
        isPhotoActive(env.DB, photo.id),
        env.PHOTOS_BUCKET.head(original.key),
      ]);
      if (!stillActive || currentOriginal?.etag !== original.etag) {
        await env.PHOTOS_BUCKET.delete(targetKey);
        return null;
      }

      return await env.PHOTOS_BUCKET.get(targetKey);
    } catch (error) {
      console.error("Transform error:", error);
      return null;
    } finally {
      inFlightTransforms.delete(cacheKey);
    }
  })();

  inFlightTransforms.set(cacheKey, transformPromise);
  return transformPromise;
}

// ============ OPENAPI SPEC ============

function getOpenApiSpec(baseUrl: string): object {
  return {
    openapi: "3.0.3",
    info: {
      title: "photos-api",
      description:
        "Shared photo storage API for kylies.photos and kylieis.online. Provides image serving with on-demand resizing and photo metadata.",
      version: "1.0.0",
      contact: { name: "Kylie Czajkowski", url: "https://kylieis.online" },
    },
    servers: [{ url: baseUrl }],
    paths: {
      "/img/{photoId}": {
        get: {
          summary: "Get photo image",
          description:
            "Serves the photo image. Optionally resize by specifying width. Resized images are converted to WebP and cached.",
          tags: ["Images"],
          parameters: [
            {
              name: "photoId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "The canonical photo ID or a compatibility alias",
              example: "517c0f03a93c",
            },
            {
              name: "w",
              in: "query",
              required: false,
              schema: { type: "integer", enum: [200, 400, 800, 1600] },
              description: "Resize width in pixels. Omit for original.",
            },
            {
              name: "format",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["webp", "jpeg"], default: "webp" },
              description: "Output format for resized images. Use jpeg for consumers that cannot decode WebP.",
            },
            {
              name: "v",
              in: "query",
              required: false,
              schema: { type: "string" },
              description:
                "Cache-busting version, ignored by the server. Responses are cached as immutable for a year, and a photo's image can be replaced in place, so pass the first 12 characters of the photo's sha256 to get a URL that changes when the image does.",
              example: "a1b2c3d4e5f6",
            },
          ],
          responses: {
            "200": {
              description: "Photo image",
              content: {
                "image/jpeg": { schema: { type: "string", format: "binary" } },
                "image/webp": { schema: { type: "string", format: "binary" } },
              },
            },
            "400": { description: "Invalid width or format parameter" },
            "404": { description: "Photo not found" },
          },
        },
      },
      "/api/photos": {
        get: {
          summary: "List photos",
          description: "Returns a paginated list of photos with optional filtering by site.",
          tags: ["Metadata"],
          parameters: [
            {
              name: "site",
              in: "query",
              required: false,
              schema: { type: "string" },
              description: "Filter by site (e.g., 'climb-log')",
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", default: 50, maximum: 100 },
              description: "Number of photos to return (max 100)",
            },
            {
              name: "offset",
              in: "query",
              required: false,
              schema: { type: "integer", default: 0 },
              description: "Offset for pagination",
            },
          ],
          responses: {
            "200": {
              description: "List of photos",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      photos: {
                        type: "array",
                        items: { $ref: "#/components/schemas/Photo" },
                      },
                      meta: {
                        type: "object",
                        properties: {
                          limit: { type: "integer" },
                          offset: { type: "integer" },
                          count: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/climb-locations": {
        get: {
          summary: "Approximate map position for each outing",
          description:
            "One position per kylies.photos outing, taken from the GPS of its highest linked Listed or Link-only photo and rounded to 2 decimals (about 1 km).",
          tags: ["Climbs"],
          responses: {
            "200": {
              description: "Outing positions",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      locations: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            climb_id: { type: "string" },
                            latitude: { type: "number" },
                            longitude: { type: "number" },
                            photo_id: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/collections/{slug}/photos": {
        get: {
          summary: "List photos in a public collection",
          tags: ["Collections"],
          parameters: [
            {
              name: "slug",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", default: 50, maximum: 100 },
            },
            {
              name: "offset",
              in: "query",
              schema: { type: "integer", default: 0 },
            },
          ],
          responses: {
            "200": { description: "Ordered public collection photos" },
            "404": { description: "Public collection not found" },
          },
        },
      },
      "/api/people/{slug}/photos": {
        get: {
          summary: "List public photos for an approved person",
          tags: ["People"],
          parameters: [
            {
              name: "slug",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", default: 50, maximum: 100 },
            },
            {
              name: "offset",
              in: "query",
              schema: { type: "integer", default: 0 },
            },
          ],
          responses: {
            "200": { description: "Ordered public photos for the person" },
            "404": { description: "Public person not found" },
          },
        },
      },
      "/api/photos/{photoId}": {
        get: {
          summary: "Get photo metadata",
          description: "Returns metadata for a single photo by canonical ID or compatibility alias.",
          tags: ["Metadata"],
          parameters: [
            {
              name: "photoId",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "The canonical photo ID or a compatibility alias",
              example: "517c0f03a93c",
            },
          ],
          responses: {
            "200": {
              description: "Photo metadata",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Photo" },
                },
              },
            },
            "404": { description: "Photo not found" },
          },
        },
      },
    },
    components: {
      schemas: {
        Photo: {
          type: "object",
          properties: {
            id: { type: "string", example: "517c0f03a93c" },
            title: { type: "string", nullable: true, example: "Paintbrush on Spencer Peak" },
            caption: { type: "string", nullable: true },
            location: { type: "string", nullable: true, example: "Caribou-Targhee NF, Idaho" },
            date: { type: "string", format: "date", nullable: true, example: "2024-08-04" },
            width: { type: "integer", nullable: true, example: 768 },
            height: { type: "integer", nullable: true, example: 1024 },
            blurhash: { type: "string", nullable: true, example: "L:E|G2f+Wot7t:WDjZbIx^oJo0kC" },
            format: { type: "string", example: "jpeg" },
            size_bytes: { type: "integer", nullable: true },
            site: { type: "string", example: "climb-log" },
            source: { type: "string", nullable: true, example: "flickr" },
            tags: { type: "string", nullable: true },
            exclude: { type: "integer", enum: [0, 1], description: "Legacy; always 0 for public (Listed) photos and 1 otherwise." },
            status: { type: "string", enum: ["active", "quarantined"] },
            visibility: {
              type: "string",
              enum: ["public", "unlisted", "private"],
              description: "public = Listed (portfolio and automatic listings), unlisted = Link-only (only where linked or featured), private = not served.",
            },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
      },
    },
    tags: [
      { name: "Images", description: "Image serving endpoints" },
      { name: "Metadata", description: "Photo metadata endpoints" },
      { name: "Collections", description: "Curated public photo collections" },
      { name: "People", description: "Approved public subject groupings" },
      { name: "Climbs", description: "Photo data for kylies.photos outings" },
    ],
  };
}

/** RPC entrypoint for climb-log's Notion sync. Only reachable through a service binding. */
export class GearAssets extends WorkerEntrypoint<Env> {
  async syncGearImages(items: GearImageItem[], options?: GearImageSyncOptions) {
    return syncGearImages(this.env, items, options);
  }
}

/** RPC entrypoint for climb-log's nightly sync. Only reachable through a service binding. */
export class PhotoCollections extends WorkerEntrypoint<Env> {
  async fillAboutCollection(options?: { dryRun?: boolean }) {
    return fillAboutCollection(this.env.DB, options);
  }
}

export default app;
