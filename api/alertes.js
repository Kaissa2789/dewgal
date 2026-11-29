import { db } from './_lib.js';

// Désinscription des alertes « nouveaux profils » : /api/alertes?t=EDIT_TOKEN
export default async function handler(req, res) {
  const t = new URL(req.url, 'http://x').searchParams.get('t') || '';
  let ok = false;
  if (/^[0-9a-f-]{36}$/i.test(t)) {
    const { data } = await db().from('annonces').update({ alertes: false }).eq('edit_token', t).select('id');
    ok = Boolean(data && data.length);
  }
  res.statusCode = ok ? 200 : 404;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dewgal</title><link rel="stylesheet" href="/assets/style.css"></head><body><main class="wrap narrow"><div class="top"><a class="logo" href="/">DEWGAL</a></div><h1>${ok ? 'C’est noté' : 'Lien invalide'}</h1><p class="lead">${ok ? 'Vous ne recevrez plus d’emails pour les nouveaux profils. Vous pouvez les réactiver depuis le lien « Modifier mon annonce ».' : 'Ce lien ne fonctionne pas ou plus.'}</p><p><a href="/annonces.html">Voir les annonces</a></p></main></body></html>`);
}
