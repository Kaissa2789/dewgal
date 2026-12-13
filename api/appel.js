import { db, stripe, json, readBody, clean, isEmail, dateAppel, PRIX, SITE } from './_lib.js';

// GET  /api/appel           → créneaux libres à venir
// POST /api/appel { id, … } → bloque le créneau 30 min et renvoie le lien de paiement
async function traiter(req, res) {
  const sb = db();
  const now = new Date();
  if (req.method === 'GET') {
    const dans2h = new Date(now.getTime() + 2 * 3600000).toISOString();
    const { data } = await sb.from('creneaux').select('id, debut, statut, hold_until').gte('debut', dans2h).order('debut').limit(60);
    const libres = (data || []).filter((c) => c.statut === 'libre' || (c.statut === 'attente' && c.hold_until < now.toISOString())).map((c) => ({ id: c.id, debut: c.debut }));
    res.setHeader('Cache-Control', 'no-store');
    return json(res, 200, { creneaux: libres });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'Méthode non autorisée' });

  const b = await readBody(req);
  const id = parseInt(b.id, 10);
  const d = { prenom: clean(b.prenom, 40), email: clean(b.email, 120), telephone: clean(b.telephone, 30), objet: clean(b.objet, 600) };
  if (!id || !d.prenom || !d.telephone) return json(res, 400, { error: 'Merci de choisir un créneau et de remplir votre prénom et votre téléphone.' });
  if (!isEmail(d.email)) return json(res, 400, { error: 'Adresse email invalide.' });
  if (b.consent !== true) return json(res, 400, { error: 'Merci de cocher la case de consentement.' });

  // on bloque le créneau 31 min (durée de vie de la page de paiement) : s'il est déjà pris, personne d'autre ne l'obtient
  const hold = new Date(now.getTime() + 31 * 60000).toISOString();
  const { data: c } = await sb.from('creneaux').update({ statut: 'attente', hold_until: hold, ...d })
    .eq('id', id).gte('debut', new Date(now.getTime() + 2 * 3600000).toISOString())
    .or(`statut.eq.libre,and(statut.eq.attente,hold_until.lt.${now.toISOString()})`)
    .select('id, debut').maybeSingle();
  if (!c) return json(res, 409, { error: 'Ce créneau vient d’être réservé. Choisissez-en un autre.' });

  const session = await stripe().checkout.sessions.create({
    mode: 'payment',
    customer_email: d.email,
    expires_at: Math.floor(now.getTime() / 1000) + 30 * 60,
    line_items: [{ quantity: 1, price_data: { currency: 'eur', unit_amount: PRIX.appel, product_data: { name: `Appel conseil 20 min · ${dateAppel(c.debut)}` } } }],
    metadata: { type: 'appel', id: String(c.id) },
    payment_intent_data: { metadata: { type: 'appel', id: String(c.id) } },
    success_url: `${SITE}/merci.html?type=appel`,
    cancel_url: `${SITE}/appel.html`,
  });
  await sb.from('creneaux').update({ stripe_session: session.id }).eq('id', c.id);
  return json(res, 200, { url: session.url });
}

export default async function handler(req, res) {
  try { return await traiter(req, res); }
  catch (e) {
    console.error(e);
    const msg = e?.type?.startsWith?.('Stripe') ? `Paiement indisponible (${e.code || e.type}) : ${e.message}` : 'Une erreur est survenue, réessayez dans un instant.';
    return json(res, 500, { error: msg });
  }
}
