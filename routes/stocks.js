const express = require('express');
const axios = require('axios');
const router = express.Router();

const SYMBOL = /^[A-Z.]{1,10}$/;
const MAX_SYMBOLS = 8; // Finnhub free tier: 60 calls/min, one call per symbol

// GET /api/stocks?symbols=AAPL,NVDA → [{ symbol, price, changePct }]
router.get('/', async (req, res) => {
  const symbols = String(req.query.symbols || '').toUpperCase().split(',').filter(Boolean);

  if (!symbols.length || symbols.length > MAX_SYMBOLS || !symbols.every((s) => SYMBOL.test(s))) {
    return res.status(400).json({ error: `symbols must be 1-${MAX_SYMBOLS} tickers, comma-separated` });
  }
  if (!process.env.FINNHUB_API_KEY) {
    return res.status(500).json({ error: 'FINNHUB_API_KEY is not set' });
  }

  try {
    const quotes = await Promise.all(symbols.map(async (symbol) => {
      const { data } = await axios.get('https://finnhub.io/api/v1/quote', {
        params: { symbol, token: process.env.FINNHUB_API_KEY },
      });
      // Unknown tickers come back as all zeros rather than an error
      return data.c ? { symbol, price: data.c, changePct: data.dp } : null;
    }));
    res.json(quotes.filter(Boolean));
  } catch (err) {
    console.error('Stocks proxy error:', err.message);
    res.status(502).json({ error: 'Failed to fetch stock quotes' });
  }
});

// GET /api/stocks/search?q=apple → [{ symbol, name }] (US listings only)
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q || q.length > 30) {
    return res.status(400).json({ error: 'q must be 1-30 characters' });
  }
  if (!process.env.FINNHUB_API_KEY) {
    return res.status(500).json({ error: 'FINNHUB_API_KEY is not set' });
  }

  try {
    const { data } = await axios.get('https://finnhub.io/api/v1/search', {
      params: { q, exchange: 'US', token: process.env.FINNHUB_API_KEY },
    });
    const results = (data.result || [])
      .filter((r) => SYMBOL.test(r.symbol))
      .slice(0, 6)
      .map((r) => ({ symbol: r.symbol, name: r.description }));
    res.json(results);
  } catch (err) {
    console.error('Stock search error:', err.message);
    res.status(502).json({ error: 'Failed to search symbols' });
  }
});

module.exports = router;
