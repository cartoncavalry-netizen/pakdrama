// Vercel entry point: every request is rewritten here (see vercel.json)
const { handler } = require('../addon.js');
module.exports = (req, res) => handler(req, res);
