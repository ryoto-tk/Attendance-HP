// POST /api/onboarding-verify
// body: { token }
// オンボーディングURLのトークンを検証し、画面の自動入力に必要な最小限の情報だけを返す。
// Stripe ID などの内部情報は返さない。

const admin = require('firebase-admin');

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}
const db = admin.firestore();

function parseBody(req) {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch (e) { return {}; }
  }
  return req.body || {};
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

  const body = parseBody(req);
  const token = typeof body.token === 'string' ? body.token.trim() : '';

  // generateToken() は 16バイト = 32文字の hex
  if (!/^[a-f0-9]{32}$/.test(token)) {
    return res.status(404).json({ error: 'invalid_token' });
  }

  try {
    const snap = await db.collection('saasCustomers')
      .where('onboardingToken', '==', token)
      .limit(1)
      .get();

    if (snap.empty) return res.status(404).json({ error: 'invalid_token' });

    const doc = snap.docs[0];
    const d = doc.data();

    return res.status(200).json({
      companyId: doc.id,
      companyName: d.company || '',
      email: d.email || '',
      users: d.users || null,
      completed: d.onboardingStatus === 'completed',
    });
  } catch (err) {
    console.error('onboarding-verify error:', err.message);
    return res.status(500).json({ error: 'server_error' });
  }
};
