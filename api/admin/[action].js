// One function for the admin's JSON endpoints, because Vercel's free plan allows 12 functions
// per site. /api/admin/<action> lands here and runs _<action>.js unchanged. The two uploads keep
// their own functions (upload-photo.js, upload-thumb.js), since they read the raw body.
const handlers = {
  'create-project': require('./_create-project'),
  'delete-asset': require('./_delete-asset'),
  'delete-project': require('./_delete-project'),
  'finalize-project': require('./_finalize-project'),
  'list-assets': require('./_list-assets'),
  'list-projects': require('./_list-projects'),
  'login': require('./_login'),
  'replace-video-finalize': require('./_replace-video-finalize'),
  'request-code': require('./_request-code'),
  'update-feed-order': require('./_update-feed-order'),
  'update-project': require('./_update-project'),
};

module.exports = async (req, res) => {
  const handler = Object.prototype.hasOwnProperty.call(handlers, req.query.action) ? handlers[req.query.action] : null;
  if (!handler) return res.status(404).json({ error: 'Not found' });
  return handler(req, res);
};
