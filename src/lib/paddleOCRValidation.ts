import path from 'path';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AnalyzeResult {
  /** "selected" | "review" | "rejected" */
  status: 'selected' | 'review' | 'rejected';
  reason: string;
  rating: number | null;
  text_preview: string;
  reviewer_name: string;
  name_matched: boolean;
}

/** Shape used by the submissions route and ocr-test route */
export interface SimpleOCRResult {
  reviewerName: string;
  starRating: number | null;
  reviewText: string;
  confidence: number;
  nameMatched: boolean;
  allLines: string[];
  rawText: string;
  /** Full analyze.py result for detailed logging */
  analyzeResult: AnalyzeResult | null;
}

export interface SimpleValidationResult {
  status: 'approved' | 'hold';
  score: number;
  /** Category-wise score breakdown for admin display */
  scoreBreakdown: {
    nameMatch:     number;
    reviewQuality: number;
  };
  nameMatched: boolean;
  starRating: number | null;
  reviewText: string;
  reviewerName: string;
  reviewQuality: 'genuine' | 'hold';
  reason: string;
}

// ─── analyze.py Runner ────────────────────────────────────────────────────────

/**
 * Call analyze.py with the image saved to a temp file.
 * analyze.py uses PaddleOCR + OpenCV HSV star detection.
 *
 * Returns the full AnalyzeResult JSON from analyze.py.
 */
async function runAnalyze(base64Image: string, submittedName: string): Promise<AnalyzeResult> {
  const fallback: AnalyzeResult = {
    status: 'rejected',
    reason: 'analyze.py failed or returned no output',
    rating: null,
    text_preview: '',
    reviewer_name: '',
    name_matched: false,
  };

  // Decode base64 → temp PNG file (analyze.py needs a file path)
  const base64Data = base64Image.includes(',') ? base64Image.split(',')[1] : base64Image;
  const tmpPath = path.join(os.tmpdir(), `review_${Date.now()}.png`);

  try {
    fs.writeFileSync(tmpPath, Buffer.from(base64Data, 'base64'));
  } catch (e) {
    console.error('[Analyze] Failed to write temp file:', e);
    return fallback;
  }

  return new Promise((resolve) => {
    const scriptPath = path.resolve(process.cwd(), 'analyze.py');
    const python = process.env.PYTHON_BIN || 'python3';

    const args = [scriptPath, tmpPath];
    if (submittedName) args.push(submittedName);

    console.log(`[Analyze] Running: ${python} analyze.py <tmpfile> "${submittedName}"`);

    const child = execFile(
      python,
      args,
      { maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        // Always clean up temp file
        try { fs.unlinkSync(tmpPath); } catch {}

        if (stderr && stderr.trim()) {
          console.log('[Analyze debug]\n' + stderr.trim().substring(0, 1500));
        }

        if (error) {
          console.error('[Analyze] Process error:', error.message);
          resolve(fallback);
          return;
        }

        const raw = stdout.trim();
        if (!raw) {
          console.error('[Analyze] Empty stdout');
          resolve(fallback);
          return;
        }

        try {
          const parsed = JSON.parse(raw) as AnalyzeResult;
          console.log(`[Analyze] Result: status=${parsed.status}, rating=${parsed.rating}, name_matched=${parsed.name_matched}`);
          console.log(`[Analyze] Reason: ${parsed.reason}`);
          console.log(`[Analyze] Preview: "${parsed.text_preview?.substring(0, 150)}"`);
          resolve(parsed);
        } catch (e) {
          console.error('[Analyze] JSON parse error:', e);
          console.error('[Analyze] Raw stdout:', raw.substring(0, 300));
          resolve(fallback);
        }
      }
    );

    // analyze.py reads from file path arg, not stdin — nothing to write
    if (child.stdin) child.stdin.end();
  });
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Main entry point.
 * Calls analyze.py which runs PaddleOCR + OpenCV HSV star detection.
 * Returns SimpleOCRResult compatible with existing routes.
 */
export async function extractReviewSimple(
  base64Image: string,
  submittedName: string
): Promise<SimpleOCRResult> {
  const empty: SimpleOCRResult = {
    reviewerName: '',
    starRating: null,
    reviewText: '',
    confidence: 0,
    nameMatched: false,
    allLines: [],
    rawText: '',
    analyzeResult: null,
  };

  try {
    const result = await runAnalyze(base64Image, submittedName);

    return {
      reviewerName: result.reviewer_name || '',
      starRating: result.rating,
      reviewText: result.text_preview || '',
      confidence: result.rating !== null ? 85 : 50, // visual detection = high confidence
      nameMatched: result.name_matched,
      allLines: result.text_preview ? result.text_preview.split('\n') : [],
      rawText: result.text_preview || '',
      analyzeResult: result,
    };
  } catch (err) {
    console.error('[extractReviewSimple] Error:', err);
    return empty;
  }
}

function getSentiment(text: string): 'positive' | 'negative' | 'neutral' {
  if (!text) return 'neutral';
  const t = text.toLowerCase();
  const positiveWords = ['good', 'great', 'excellent', 'awesome', 'perfect', 'nice', 'love', 'best', 'amazing', 'helpful', 'wow', 'superb', 'fantastic', 'brilliant', 'wonderful', 'happy', 'impressed', 'satisfied', 'beautiful', 'easy', 'neat'];
  const negativeWords = ['bad', 'worst', 'poor', 'terrible', 'hate', 'useless', 'disappointed', 'awful', 'horrible', 'trash', 'garbage', 'broken', 'slow', 'annoying', 'frustrating', 'hard', 'difficult', 'waste', 'sad'];
  
  let pos = 0;
  let neg = 0;
  const words = t.match(/\b\w+\b/g) || [];
  
  for (const w of words) {
    if (positiveWords.includes(w)) pos++;
    if (negativeWords.includes(w)) neg++;
  }
  
  if (pos > neg) return 'positive';
  if (neg > pos) return 'negative';
  return 'neutral';
}

/**
 * Validate the analyze.py result using the new scoring spec:
 *
 * NAME MATCH    (30 pts) — exact/fuzzy match → 30, no match → REJECT
 * REVIEW QUALITY(70 pts) — genuine=70, short=30, empty=0
 */
export function validateSimple(result: SimpleOCRResult): SimpleValidationResult {
  const ar = result.analyzeResult;
  const { starRating, nameMatched, reviewText, confidence } = result;

  // ── OCR failed entirely ───────────────────────────────────────────────────
  if (!ar) {
    return {
      status: 'hold', score: 0,
      scoreBreakdown: { nameMatch: 0, reviewQuality: 0 },
      nameMatched, starRating,
      reviewText, reviewerName: result.reviewerName,
      reviewQuality: 'hold',
      reason: 'OCR analysis failed — held for manual review',
    };
  }

  // ── Map analyze.py status → submission status ─────────────────────────────
  // selected  → approved (genuine review, rating ≥ 3, name matched)
  // review    → hold    (short review, 2 stars, name mismatch, rating unclear)
  // rejected  → hold    (1 star, no review — admin sees it)
  let status: 'approved' | 'hold';
  let reviewQuality: 'genuine' | 'hold';

  if (ar.status === 'selected') {
    status = 'approved';
    reviewQuality = 'genuine';
  } else {
    status = 'hold';
    reviewQuality = 'hold';
  }

  // ── Category scores ─────────────────────────────────────────
  const breakdown = {
    nameMatch: 0,
    starRating: 0,
    contentValidity: 0,
    reviewLength: 0,
    reviewQuality: 0,
    sentimentScore: 0
  } as any;

  // 1. Name Match (15 pts)
  if (nameMatched) breakdown.nameMatch = 15;

  // 2. Star Rating (20 pts)
  if (starRating !== null) {
    if      (starRating === 5) breakdown.starRating = 20;
    else if (starRating === 4) breakdown.starRating = 15;
    else if (starRating === 3) breakdown.starRating = 10;
    else                       breakdown.starRating = 0; // 1 and 2 stars = 0 pts
  }

  // 3. Content Validity (10 pts)
  const containsLetters = /[a-zA-Z]/.test(reviewText);
  if (reviewText.trim().length === 0 || !containsLetters) {
    breakdown.contentValidity = 0; // Empty or special characters only
  } else {
    breakdown.contentValidity = 10; // Contains actual letters
  }

  // 4. Review Length (15 pts)
  const charCount = reviewText.trim().length;
  if (charCount > 100) {
    breakdown.reviewLength = 15;
  } else if (charCount > 30) {
    breakdown.reviewLength = 10;
  } else if (charCount > 0) {
    breakdown.reviewLength = 5;
  } else {
    breakdown.reviewLength = 0;
  }

  // 5. Review Quality (25 pts)
  const isShortReview = ar.status !== 'selected' &&
    ((ar.reason || '').toLowerCase().includes('short') ||
     (ar.reason || '').toLowerCase().includes('low-effort') ||
     (ar.reason || '').toLowerCase().includes('too short') ||
     reviewText.split(' ').length < 4);

  if (!containsLetters) {
    breakdown.reviewQuality = 0;
  } else if (isShortReview) {
    breakdown.reviewQuality = 10; // Simple / short review
  } else {
    breakdown.reviewQuality = 25; // Genuine review
  }

  // 6. Sentiment Score (15 pts)
  const sentiment = getSentiment(reviewText);
  if (sentiment === 'positive') breakdown.sentimentScore = 15;
  else if (sentiment === 'neutral') breakdown.sentimentScore = 10;
  else breakdown.sentimentScore = 5; // Negative still gets minor points

  // ── Explicit Status Overrides ───────────────────────────────────────────
  // Ensure that 5-star empty reviews and low-star genuine reviews are ALWAYS held
  if (starRating === 5 && breakdown.contentValidity === 0) {
    status = 'hold';
    ar.reason = '5-star rating provided, but review text is empty or only special characters.';
  } else if ((starRating === 1 || starRating === 2) && breakdown.reviewQuality > 0) {
    status = 'hold';
    ar.reason = `${starRating}-star rating provided with a genuine review. Placed on hold.`;
  }

  const score = Math.max(0, Math.min(
    breakdown.nameMatch + breakdown.starRating + breakdown.contentValidity + breakdown.reviewLength + breakdown.reviewQuality + breakdown.sentimentScore,
    100
  ));

  // ── Final decision ────────────────────────────────────────────────────────
  // status and reviewQuality are already set above from ar.status.
  // The score determines the final outcome — analyze.py already made the
  // approve/hold/reject decision based on review quality + stars + name match.

  console.log(`[Validate] status=${status} score=${score} nameMatched=${nameMatched}`);
  console.log(`[Validate] breakdown: name=${breakdown.nameMatch} quality=${breakdown.reviewQuality}`);
  console.log(`[Validate] reason="${ar.reason}"`);

  return {
    status, score,
    scoreBreakdown: breakdown,
    nameMatched, starRating,
    reviewText, reviewerName: result.reviewerName,
    reviewQuality,
    reason: ar.reason,
  };
}
