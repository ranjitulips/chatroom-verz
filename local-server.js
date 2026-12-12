// Run the app on your own computer (no Vercel needed): node local-server.js
// Reads settings from environment variables (see .env.example).
const path = require('path');
const express = require('express');
const handler = require('./api/app');
const app = express();
app.use('/api/app', express.json({ limit: '10kb' }), express.text({ type: 'text/*', limit: '10kb' }), (req, res) => handler(req, res));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public')));
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Chat: http://localhost:${port}/   Admin: http://localhost:${port}/admin`));
