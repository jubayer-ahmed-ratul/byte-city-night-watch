const express = require('express');
const routes = require('./routes');

const app = express();

app.use(express.json());

// Handle malformed JSON bodies from express.json()
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }
  return next(err);
});

app.use('/', routes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'NOT_FOUND' });
});

// 500 handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});

module.exports = app;
