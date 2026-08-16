const express = require('express');
const axios = require('axios');

const router = express.Router();

// Preferred model first; fall back when it's overloaded (503) or slow.
// flash-lite runs thinking off by default, so no thinkingConfig for it.
const GEMINI_MODELS = [
  {
    model: 'gemini-3.5-flash',
    thinkingConfig: { thinkingLevel: 'MINIMAL' },
  },
  {
    model: 'gemini-3.1-flash-lite',
  },
];

const geminiUrl = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_PROMPT_LEN = 200;

const COLORS_SCHEMA = {
  type: 'ARRAY',
  description:
    'Exactly 4 hex color strings forming a harmonious mesh gradient palette.',
  items: {
    type: 'STRING',
  },
  minItems: 4,
  maxItems: 4,
};

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    colors: COLORS_SCHEMA,
  },
  required: ['colors'],
};

const DAILY_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    colors: COLORS_SCHEMA,
    name: {
      type: 'STRING',
      description:
        'Two or three word name for the palette, like a paint chip or a film stock.',
    },
    note: {
      type: 'STRING',
      description:
        "One short sentence, under 90 characters, on the palette's mood or where the colors come from.",
    },
  },
  required: ['colors', 'name', 'note'],
};

function buildPrompt(userPrompt) {
  return `
You are a professional color palette designer creating a mesh gradient background.

Create exactly 4 hex colors with these roles, ordered darkest to brightest:
1. A deep base color — dark, rich, sets the mood (lightness roughly 10-35%)
2. A mid-tone wash — hue adjacent to the base
3. A second mid-tone wash — hue adjacent to the first wash
4. A bright accent glow — the light source of the scene (lightness roughly 65-90%)

Rules:
- Keep hues mostly analogous (neighbors on the color wheel); at most ONE color
  may contrast for tension.
- Spread the lightness values wide apart — the gradient needs depth, and colors
  with similar lightness flatten into each other.
- Every color must be saturated enough to survive blending; avoid grayish,
  desaturated mid-tones, which turn to mud when washes overlap.

Consider mood, lighting, atmosphere, time of day, and emotional tone.

Scene:
"${userPrompt}"

Return only JSON:
{
  "colors": [
    "#112233",
    "#445566",
    "#AABBCC",
    "#DDEEFF"
  ]
}
`;
}

function parseGeminiJson(data) {
  const candidate = data?.candidates?.[0];

  if (!candidate) {
    throw new Error('Gemini returned no candidates');
  }

  if (candidate.finishReason && candidate.finishReason !== 'STOP') {
    throw new Error(
      `Gemini stopped early: ${candidate.finishReason}`
    );
  }

  const text =
    candidate?.content?.parts?.[0]?.text;

  if (!text) {
    throw new Error('Missing Gemini response text');
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Gemini response is not valid JSON');
  }
}

function validateColors(colors) {
  if (!Array.isArray(colors) || colors.length !== 4) {
    throw new Error('Expected exactly 4 colors');
  }

  const normalized = colors.map((c) =>
    typeof c === 'string' ? c.trim() : c
  );

  if (
    !normalized.every(
      (c) =>
        typeof c === 'string' &&
        HEX_RE.test(c)
    )
  ) {
    throw new Error('Invalid hex colors returned');
  }

  return normalized;
}

function parseGeminiResponse(data) {
  return validateColors(parseGeminiJson(data).colors);
}

// Try each model in turn; a model that errors, times out, or returns
// unparseable JSON just hands off to the next one.
async function callGemini(promptText, schema, apiKey) {
  for (const { model, thinkingConfig } of GEMINI_MODELS) {
    try {
      const response = await axios.post(
        geminiUrl(model),
        {
          contents: [
            {
              parts: [{ text: promptText }],
            },
          ],

          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: schema,
            ...(thinkingConfig ? { thinkingConfig } : {}),
          },
        },

        {
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },

          // Gemini 3.5 Flash has been observed taking 12s+ even on minimal
          // thinking; keep per-attempt timeout short enough that the
          // fallback model still gets a turn within the request
          timeout: 20000,
        }
      );

      return parseGeminiJson(response.data);

    } catch (err) {

      if (err.response) {
        console.error(
          `Gemini API Error (${model}):`,
          err.response.status,
          JSON.stringify(
            err.response.data,
            null,
            2
          )
        );
      } else {
        console.error(
          `Gradient generation error (${model}):`,
          err.message
        );
      }
      // fall through to the next model
    }
  }

  throw new Error('All Gemini models failed');
}


// POST /api/gradient
// Body: { prompt: "sunset beach" }
// Response: { colors: ["#...", "#...", "#...", "#..."] }

router.post('/', async (req, res) => {
  const { prompt } = req.body || {};

  if (
    typeof prompt !== 'string' ||
    prompt.trim().length === 0
  ) {
    return res.status(400).json({
      error: 'prompt is required',
    });
  }

  if (prompt.length > MAX_PROMPT_LEN) {
    return res.status(400).json({
      error: `prompt must be ${MAX_PROMPT_LEN} characters or fewer`,
    });
  }


  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      error: 'Gemini API key not configured',
    });
  }


  try {
    const parsed = await callGemini(
      buildPrompt(prompt.trim()),
      RESPONSE_SCHEMA,
      apiKey
    );

    return res.json({
      colors: validateColors(parsed?.colors),
    });
  } catch (err) {
    console.error('Gradient generation failed:', err.message);

    return res.status(502).json({
      error: 'Failed to generate gradient colors',
    });
  }
});


// ── Gradient of the day ───────────────────────────────────────────────
//
// Asking a model for "a beautiful gradient" every morning returns the same
// teal-and-violet sunset forever — it collapses onto the mode. So the day
// picks the brief and the model only executes it:
//
//   - hue anchor advances by the golden angle (137.5°) each day, which puts
//     consecutive days on opposite sides of the wheel and takes years to
//     land on the same hue twice
//   - harmony scheme and inspiration domain advance on their own coprime
//     strides, so the (hue, harmony, source) triple effectively never repeats
//   - the 6-hour block only sets the light key, so a day keeps one identity
//     from dawn to midnight instead of jumping palettes
//
// Colors that come back are then repaired against the brief (see
// applyBrief), because a model that drifts back to its favourite blue is
// exactly the failure this endpoint exists to prevent.

const BLOCKS = ['night', 'morning', 'afternoon', 'evening']; // idx = floor(hour / 6)

const GOLDEN_ANGLE = 137.508;

// Prime count, strode by 7 — every source is used once before any repeats.
const INSPIRATIONS = [
  'mineral specimens: azurite, malachite, pyrite in matrix',
  'expired film stock, shifted and grainy',
  'deep-sea bioluminescence at 800 metres',
  'glazed stoneware pulled from a reduction kiln',
  'indigo and madder root dye vats',
  'atmospheric optics: halos, glories, alpenglow',
  'tropical bird plumage, iridescent and matte together',
  'mid-century travel poster, four-plate offset printing',
  'the flesh and skin of stone fruit, cut open',
  'oxidised copper roofing and weathered bronze',
  'neon signage reflected in wet asphalt',
  'stained glass in a north-facing clerestory',
  'aurora over snowfields',
  'desert sandstone strata at different depths',
  'Japanese woodblock print pigments, faded unevenly',
  'coral reef at snorkel depth in flat light',
  'blast furnace and molten metal pour',
  'lichen and moss on north-side granite',
  'vintage synthesiser panel: cream, oxblood, walnut',
  'fog rolling through pine at blue hour',
  'tide pools at low tide, wet and dry zones',
  'saffron, turmeric and paprika in an open market',
  'ice core samples and glacial meltwater',
];

// Strode by 3 against a length of 7 — cycles through all seven.
const HARMONIES = [
  'analogous — all four hues within a 60° arc, depth carried entirely by lightness',
  'split-complementary — three neighbours plus one hue from across the wheel',
  'triadic — three hues roughly 120° apart, the fourth a tint of the first',
  'near-monochrome with one accent — three shades of one hue, one hue far away',
  'complementary tension — two warm, two cool, meeting in the middle values',
  'analogous warm-to-cool drift — hues walking steadily around a 90° arc',
  'muted field with a hot accent — three low-chroma hues, one that burns',
];

const LIGHT_KEYS = {
  night: 'deep and low-key — the base near black, the accent a small distant light source',
  morning: 'bright and high-key — clean light, airy mid-tones, low contrast in the shadows',
  afternoon: 'full sun — the most saturated block of the day, strong colour, crisp separation',
  evening: 'warm and falling — long low light, rich mid-tones, the accent glowing rather than lit',
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dayIndex(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function dailyBrief(dateStr, block) {
  const n = dayIndex(dateStr);
  // n can be negative for pre-1970 dates; keep every index non-negative
  const pick = (arr, stride) => arr[((n * stride) % arr.length + arr.length) % arr.length];

  return {
    anchorHue: Math.round((((n * GOLDEN_ANGLE) % 360) + 360) % 360),
    harmony: pick(HARMONIES, 3),
    inspiration: pick(INSPIRATIONS, 7),
    lightKey: LIGHT_KEYS[block],
  };
}

function hueName(h) {
  const names = [
    [15, 'red'], [45, 'orange'], [70, 'yellow'], [95, 'yellow-green'],
    [150, 'green'], [175, 'teal'], [200, 'cyan'], [235, 'blue'],
    [265, 'indigo'], [290, 'violet'], [325, 'magenta'], [345, 'crimson'],
  ];
  for (const [limit, name] of names) if (h < limit) return name;
  return 'red';
}

function buildDailyPrompt(dateStr, block, brief) {
  return `
You are the colourist on duty. Every day you mix one palette, and it must not
resemble yesterday's. Today's brief is fixed — work inside it, do not
substitute your own preferences.

Date: ${dateStr}
Time of day: ${block}

BRIEF
- Anchor hue: ${brief.anchorHue}° (${hueName(brief.anchorHue)}). At least one
  colour must sit within 20° of this hue and read as the palette's home note.
- Harmony: ${brief.harmony}
- Drawn from: ${brief.inspiration}
- Light key: ${brief.lightKey}

Return exactly 4 hex colours ordered darkest to brightest:
1. Deep base — sets the mood, lightness roughly 8-30%
2. Mid wash
3. Second mid wash
4. Bright accent — the light source of the scene, lightness roughly 68-92%

Rules:
- Spread the lightness values wide; colours of similar lightness flatten into
  each other when the washes overlap.
- Keep enough chroma to survive blending. Desaturated mid-tones turn to mud.
  Low-chroma is allowed only where the harmony calls for it, and never in
  more than two colours.
- Obey the anchor hue even when it is an unfashionable one. A yellow-green or
  ochre brief is not an invitation to drift back to blue.
- Name it like a paint chip or a film stock, not like a mood board.

Also return:
- "name": 2-3 words
- "note": one sentence under 90 characters on where the colours come from
`;
}

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;

  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }

  return { h: h * 360, s: s * 100, l: l * 100 };
}

function hslToHex({ h, s, l }) {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const m = ln - c / 2;
  const seg = [
    [c, x, 0], [x, c, 0], [0, c, x],
    [0, x, c], [x, 0, c], [c, 0, x],
  ][Math.floor(hp) % 6];

  const byte = (v) =>
    Math.max(0, Math.min(255, Math.round((v + m) * 255)))
      .toString(16)
      .padStart(2, '0');

  return `#${byte(seg[0])}${byte(seg[1])}${byte(seg[2])}`;
}

function hueDistance(a, b) {
  const d = Math.abs(((a - b) % 360 + 360) % 360);
  return d > 180 ? 360 - d : d;
}

const MIN_LIGHTNESS_SPREAD = 45;
const MAX_ANCHOR_DRIFT = 28;

// Two repairs, both aimed at failure modes we actually see from the model:
// a palette that ignored the anchor hue (the whole point of the daily brief),
// and four colours bunched at one lightness (which blur into a flat wash).
// Hue relationships within the palette are preserved in both cases — only
// the palette as a whole is rotated, and only lightness is restretched.
function applyBrief(hexes, anchorHue) {
  let hsls = hexes.map(hexToHsl);

  // The home note is the colour carrying the most actual chroma, not the
  // highest HSL saturation — a pale cream reads as s=60 while contributing
  // almost no colour, and would otherwise hijack the rotation.
  const chroma = (c) => c.s * (1 - Math.abs(c.l / 50 - 1));
  const home = hsls.reduce((best, c) => (chroma(c) > chroma(best) ? c : best), hsls[0]);

  if (hueDistance(home.h, anchorHue) > MAX_ANCHOR_DRIFT) {
    const rotation = anchorHue - home.h;
    hsls = hsls.map((c) => ({ ...c, h: ((c.h + rotation) % 360 + 360) % 360 }));
  }

  hsls.sort((a, b) => a.l - b.l);

  const spread = hsls[hsls.length - 1].l - hsls[0].l;

  if (spread < MIN_LIGHTNESS_SPREAD) {
    // Anchor the stretch at the dark end so a washed-out palette gains a real
    // base rather than blowing its accent past white.
    const base = Math.min(hsls[0].l, 22);
    hsls = hsls.map((c, i) => ({
      ...c,
      // Below ~6 points of spread the original spacing is noise, so lay the
      // four colours on an even ramp instead of amplifying it.
      l: spread < 6
        ? base + (i * MIN_LIGHTNESS_SPREAD) / (hsls.length - 1)
        : Math.max(6, Math.min(92, base + (c.l - hsls[0].l) * (MIN_LIGHTNESS_SPREAD / spread))),
    }));
  }

  return hsls.map((c) =>
    hslToHex({ h: c.h, s: Math.round(c.s), l: Math.round(c.l) })
  );
}

// Hue offsets from the anchor, one per harmony, in HARMONIES order. The
// frontend carries the same table for when the backend itself is unreachable.
const HARMONY_OFFSETS = [
  [0, 18, 38, 58],    // analogous
  [0, 16, 164, 196],  // split-complementary
  [0, 118, 238, 12],  // triadic
  [0, 10, 20, 186],   // near-monochrome with one accent
  [0, 14, 172, 188],  // complementary tension
  [0, 30, 60, 90],    // warm-to-cool drift
  [0, 24, 48, 200],   // muted field with a hot accent
];

// Only the last role is bright: two light colours side by side blur into a
// pastel haze, while one accent over darker washes reads as a light source.
const BLOCK_LIGHT = {
  night:     { light: [10, 22, 36, 64], sat: [45, 78] },
  morning:   { light: [28, 46, 62, 90], sat: [42, 74] },
  afternoon: { light: [22, 40, 58, 88], sat: [58, 92] },
  evening:   { light: [12, 28, 46, 80], sat: [52, 86] },
};

// The model is one way to execute the brief, not the only one. Outages are
// not always brief: one brief failed six attempts across both models over
// several minutes before recovering on its own. The brief fully determines a
// palette by itself, so the day gets its colours regardless. Deliberately NOT
// cached — the next request tries the model again and the day heals itself.
function briefPalette(date, block, brief) {
  const offsets = HARMONY_OFFSETS[HARMONIES.indexOf(brief.harmony)];
  const p = BLOCK_LIGHT[block];
  // Cheap deterministic jitter, so the same day always mixes the same colours
  let seed = dayIndex(date) * 2654435761 + block.length;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  return offsets.map((offset, i) =>
    hslToHex({
      h: brief.anchorHue + offset + (rand() - 0.5) * 14,
      s: Math.round(p.sat[0] + rand() * (p.sat[1] - p.sat[0])),
      l: Math.round(p.light[i] + (rand() - 0.5) * 6),
    })
  );
}

// One Gemini call per (date, block) serves every client. Entries hold the
// in-flight promise, not just the result, so a burst of new tabs at 6am
// doesn't fire four identical requests.
const dailyCache = new Map();
const DAILY_CACHE_MAX = 32;

function cacheDaily(key, promise) {
  dailyCache.set(key, promise);
  if (dailyCache.size > DAILY_CACHE_MAX) {
    dailyCache.delete(dailyCache.keys().next().value);
  }
  // A failed generation must not be cached, or the day is stuck with it
  promise.catch(() => dailyCache.delete(key));
  return promise;
}

// GET /api/gradient/daily?date=2026-08-16&block=morning
// Date and block come from the client so that a browser in Jakarta and one in
// New York each get their own local day, not the server's.
// Response: { colors: [...4 hex], name, note, brief: {...}, date, block, source }
// `source` is 'model' or 'brief' — the latter means the model failed and the
// palette was derived from the brief directly, so a bad day is visible in the
// payload rather than silently indistinguishable.
router.get('/daily', async (req, res) => {
  const date = String(req.query.date || '');
  const block = String(req.query.block || '');

  if (!DATE_RE.test(date) || Number.isNaN(dayIndex(date))) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }

  if (!BLOCKS.includes(block)) {
    return res.status(400).json({
      error: `block must be one of: ${BLOCKS.join(', ')}`,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({ error: 'Gemini API key not configured' });
  }

  const key = `${date}|${block}`;
  const brief = dailyBrief(date, block);
  const briefMeta = {
    brief: {
      anchorHue: brief.anchorHue,
      harmony: brief.harmony.split(' — ')[0],
      inspiration: brief.inspiration,
    },
    date,
    block,
  };

  const pending = dailyCache.get(key) || cacheDaily(key, (async () => {
    const parsed = await callGemini(
      buildDailyPrompt(date, block, brief),
      DAILY_RESPONSE_SCHEMA,
      apiKey
    );

    const colors = applyBrief(validateColors(parsed?.colors), brief.anchorHue);
    const name = typeof parsed?.name === 'string' ? parsed.name.trim().slice(0, 40) : '';
    const note = typeof parsed?.note === 'string' ? parsed.note.trim().slice(0, 120) : '';

    return {
      colors,
      name: name || `${hueName(brief.anchorHue)} study`,
      note,
      ...briefMeta,
      source: 'model',
    };
  })());

  try {
    return res.json(await pending);
  } catch (err) {
    console.error(`Daily gradient falling back to brief (${key}):`, err.message);

    return res.json({
      colors: briefPalette(date, block, brief),
      name: `${hueName(brief.anchorHue)} ${block}`,
      note: brief.inspiration,
      ...briefMeta,
      source: 'brief',
    });
  }
});


module.exports = router;
module.exports.parseGeminiResponse =
  parseGeminiResponse;
module.exports.dailyBrief = dailyBrief;
module.exports.applyBrief = applyBrief;