import { db, stripe, json, readBody, isAdmin, sendEmail, bouton, esc, addDays, dateAppel, SITE, DUREE_ANNONCE_JOURS, DUREE_UNE_JOURS } from './_lib.js';

// POST /api/admin  (en-tête x-admin-password)
//   { action: 'liste' }                         → annonces à vérifier + dernières publiées + stats
//   { action: 'valider', id }                   → publie l'annonce
//   { action: 'refuser', id, motif }            → refuse + rembourse
//   { action: 'retirer', id }                   → retire une annonce publiée (sans remboursement)
function lienModif(a) {
  return a.edit_token ? `<p style="margin-top:18px;font-size:13px">Besoin de changer quelque chose ? <a href="${SITE}/modifier.html?t=${a.edit_token}">Modifier ou retirer mon annonce</a> (lien personnel, ne le partagez pas).</p>` : '';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Méthode non autorisée' });
  if (!isAdmin(req)) return json(res, 401, { error: 'Mot de passe incorrect' });
  const b = await readBody(req);
  const sb = db();

  if (b.action === 'liste') {
    const { data: aVerifier } = await sb.from('annonces').select('*').eq('status', 'a_verifier').order('paid_at');
    for (const a of aVerifier || []) {
      if (a.selfie_path) {
        const { data } = await sb.storage.from('selfies').createSignedUrl(a.selfie_path, 900);
        a.selfie_url = data?.signedUrl || null;
      }
      if (a.photo_path) {
        const { data } = await sb.storage.from('photos').createSignedUrl(a.photo_path, 900);
        a.photo_url = data?.signedUrl || null;
      }
    }
    const { data: photos } = await sb.from('annonces').select('*').eq('status', 'publiee').not('photo_attente_path', 'is', null);
    for (const a of photos || []) {
      const [x, y] = await Promise.all([
        sb.storage.from('photos').createSignedUrl(a.photo_path, 900),
        sb.storage.from('photos').createSignedUrl(a.photo_attente_path, 900),
      ]);
      a.photo_url = x.data?.signedUrl || null; a.nouvelle_url = y.data?.signedUrl || null;
    }
    const { data: publiees } = await sb.from('annonces').select('id, prenom, age, genre, formule, published_at, expires_at, featured_until').eq('status', 'publiee').order('published_at', { ascending: false }).limit(50);
    const { data: demandes } = await sb.from('demandes').select('id, annonce_id, prenom, age, email, telephone, message, photo_path, status, created_at, signalee, partage_at').neq('status', 'attente_paiement').order('created_at', { ascending: false }).limit(50);
    const chemins = (demandes || []).map((x) => x.photo_path).filter(Boolean);
    if (chemins.length) {
      const { data: urls } = await sb.storage.from('photos').createSignedUrls(chemins, 900);
      const parChemin = Object.fromEntries((urls || []).map((u) => [u.path, u.signedUrl]));
      for (const x of demandes) x.photo_url = parChemin[x.photo_path] || null;
    }
    const depuis = new Date(Date.now() - 30 * 86400000).toISOString();
    const { data: nonPayees } = await sb.from('annonces').select('id, prenom, age, genre, formule, email, telephone, created_at').eq('status', 'attente_paiement').gte('created_at', depuis).order('created_at', { ascending: false }).limit(50);
    const { data: creneaux } = await sb.from('creneaux').select('id, debut, statut, hold_until, prenom, email, telephone, objet').gte('debut', new Date(Date.now() - 86400000).toISOString()).neq('statut', 'annule').order('debut').limit(100);
    return json(res, 200, { aVerifier: aVerifier || [], photos: photos || [], publiees: publiees || [], demandes: demandes || [], nonPayees: nonPayees || [], creneaux: creneaux || [] });
  }

  const id = parseInt(b.id, 10);
  if (b.action === 'creneau_ajout') {
    const dates = (Array.isArray(b.debuts) ? b.debuts : []).map((x) => new Date(x)).filter((x) => !isNaN(x) && x > new Date()).slice(0, 50);
    if (!dates.length) return json(res, 400, { error: 'Date invalide ou passée' });
    const { error } = await sb.from('creneaux').upsert(dates.map((x) => ({ debut: x.toISOString() })), { onConflict: 'debut', ignoreDuplicates: true });
    if (error) return json(res, 500, { error: /creneaux/.test(error.message) ? 'Lance d’abord le SQL « creneaux » dans Supabase' : error.message });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'creneau_suppr') {
    const { data } = await sb.from('creneaux').delete().eq('id', id).eq('statut', 'libre').select('id');
    if (!data || !data.length) return json(res, 409, { error: 'Créneau déjà réservé : utilise « Annuler et rembourser »' });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'creneau_annuler') {
    const { data: c } = await sb.from('creneaux').select('*').eq('id', id).single();
    if (!c || c.statut !== 'reserve') return json(res, 409, { error: 'Ce créneau n’est pas réservé' });
    if (c.payment_intent) { try { await stripe().refunds.create({ payment_intent: c.payment_intent }); } catch (e) { console.error(e); } }
    await sb.from('creneaux').update({ statut: 'annule' }).eq('id', id);
    await sendEmail({ to: c.email, subject: 'Votre appel Dewgal est annulé',
      html: `<p>Bonjour ${esc(c.prenom)},</p><p>Votre appel du ${esc(dateAppel(c.debut))} est annulé${b.motif ? ` : ${esc(b.motif)}` : ''}.</p><p>Vous êtes intégralement remboursé·e (sous 5 à 10 jours).</p>${bouton(`${SITE}/appel.html`, 'Réserver un autre créneau')}` });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'relancer') {
    // renvoie à la personne de l'annonce l'email « J'accepte / Je refuse » d'une demande en attente
    const { data: d } = await sb.from('demandes').select('*').eq('id', id).single();
    if (!d || d.status !== 'envoyee') return json(res, 409, { error: 'Cette demande n’est plus en attente' });
    const { data: an } = await sb.from('annonces').select('id, prenom, email').eq('id', d.annonce_id).single();
    if (!an) return json(res, 404, { error: 'Annonce introuvable' });
    const base = `${SITE}/api/repondre?t=${d.token}`;
    await sendEmail({ to: an.email, subject: `Rappel · ${d.prenom}, ${d.age} ans, souhaite faire votre connaissance`,
      html: `<p>Bonjour ${esc(an.prenom)},</p><p>Petit rappel : une personne souhaite faire votre connaissance suite à votre annonce N°${an.id} sur Dewgal.</p>
<p style="border-left:2px solid #e3b3b0;padding-left:14px"><strong>${esc(d.prenom)}, ${d.age} ans</strong><br>${esc(d.message || '').replace(/\n/g, '<br>')}</p>
<p>Si vous acceptez, vous découvrirez sa photo et une conversation privée s'ouvrira entre vous. Vos coordonnées restent cachées tant que vous ne décidez pas de les partager.</p>
${bouton(`${base}&r=oui`, 'J\'accepte la mise en relation')}
<p><a href="${base}&r=non" style="color:#cdbfae">Je préfère refuser</a></p>` });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'fermer') {
    // ferme une conversation (demande) signalée
    await sb.from('demandes').update({ status: 'expiree' }).eq('id', id);
    return json(res, 200, { ok: true });
  }
  const { data: a } = await sb.from('annonces').select('*').eq('id', id).single();
  if (!a) return json(res, 404, { error: 'Annonce introuvable' });

  if (b.action === 'forcer') {
    // paiement reçu autrement (Wave, Orange Money, virement…) ou offert : l'annonce passe en vérification
    if (a.status !== 'attente_paiement') return json(res, 409, { error: 'Annonce déjà payée ou traitée' });
    await sb.from('annonces').update({ status: 'a_verifier', paid_at: new Date().toISOString() }).eq('id', id);
    return json(res, 200, { ok: true });
  }

  if (b.action === 'valider') {
    if (a.status !== 'a_verifier') return json(res, 409, { error: 'Annonce déjà traitée' });
    const now = new Date();
    const maj = {
      status: 'publiee',
      published_at: now.toISOString(),
      expires_at: addDays(now, DUREE_ANNONCE_JOURS),
      featured_until: a.formule === 'une' ? addDays(now, DUREE_UNE_JOURS) : null,
      selfie_path: null,
    };
    await sb.from('annonces').update(maj).eq('id', id);
    if (a.selfie_path) await sb.storage.from('selfies').remove([a.selfie_path]); // selfie supprimé après vérification (RGPD)
    await sendEmail({ to: a.email, subject: 'Votre annonce Dewgal est en ligne ✓',
      html: `<p>Bonjour ${esc(a.prenom)},</p><p>Votre annonce N°${a.id} a été vérifiée et elle est en ligne pour 30 jours${a.formule === 'une' ? ', dont 7 jours en tête des annonces' : ''}.</p><p>Quand quelqu'un souhaitera faire votre connaissance, vous recevrez un email : vous serez libre d'accepter ou non.</p>${bouton(`${SITE}/annonces.html?n=${a.id}`, 'Voir mon annonce')}${lienModif(a)}` });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'photo_ok' || b.action === 'photo_ko') {
    if (!a.photo_attente_path) return json(res, 409, { error: 'Aucune photo en attente' });
    const ok = b.action === 'photo_ok';
    const jeter = ok ? [a.photo_path, a.flou_path] : [a.photo_attente_path, a.flou_attente_path];
    await sb.from('annonces').update(ok
      ? { photo_path: a.photo_attente_path, flou_path: a.flou_attente_path, photo_attente_path: null, flou_attente_path: null }
      : { photo_attente_path: null, flou_attente_path: null }).eq('id', id);
    if (jeter[0]) await sb.storage.from('photos').remove([jeter[0]]);
    if (jeter[1]) await sb.storage.from('flous').remove([jeter[1]]);
    await sendEmail({ to: a.email, subject: ok ? 'Votre nouvelle photo est en ligne ✓' : 'Votre nouvelle photo Dewgal',
      html: ok ? `<p>Bonjour ${esc(a.prenom)},</p><p>Votre nouvelle photo a été vérifiée : elle est maintenant sur votre annonce N°${a.id}.</p>`
               : `<p>Bonjour ${esc(a.prenom)},</p><p>Nous n'avons pas pu valider votre nouvelle photo${b.motif ? ` : ${esc(b.motif)}` : ''}. Votre annonce garde son ancienne photo.</p>${lienModif(a)}` });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'lien') {
    if (!a.edit_token) return json(res, 409, { error: 'Lance d’abord le SQL edit_token dans Supabase' });
    await sendEmail({ to: a.email, subject: 'Modifier votre annonce Dewgal', html: `<p>Bonjour ${esc(a.prenom)},</p><p>Voici votre lien personnel pour modifier ou retirer votre annonce N°${a.id}. Gardez cet email, ne le partagez pas.</p>${lienModif(a)}` });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'refuser') {
    if (a.status !== 'a_verifier') return json(res, 409, { error: 'Annonce déjà traitée' });
    if (a.payment_intent) { try { await stripe().refunds.create({ payment_intent: a.payment_intent }); } catch (e) { console.error(e); } }
    await sb.from('annonces').update({ status: 'refusee', admin_note: (b.motif || '').slice(0, 300), selfie_path: null }).eq('id', id);
    if (a.selfie_path) await sb.storage.from('selfies').remove([a.selfie_path]);
    if (a.photo_path) await sb.storage.from('photos').remove([a.photo_path]);
    if (a.flou_path) await sb.storage.from('flous').remove([a.flou_path]);
    await sendEmail({ to: a.email, subject: 'Votre annonce Dewgal',
      html: `<p>Bonjour ${esc(a.prenom)},</p><p>Nous n'avons pas pu valider votre annonce${b.motif ? ` : ${esc(b.motif)}` : ''}.</p>${a.payment_intent ? '<p>Vous êtes intégralement remboursé·e (sous 5 à 10 jours).</p>' : ''}<p>Vous pouvez en publier une nouvelle à tout moment.</p>` });
    return json(res, 200, { ok: true });
  }

  if (b.action === 'retirer') {
    // retrait pour non-respect des règles : annonce retirée + conversations de cette annonce fermées
    await sb.from('annonces').update({ status: 'expiree', expires_at: new Date().toISOString() }).eq('id', id);
    await sb.from('demandes').update({ status: 'expiree' }).eq('annonce_id', id).in('status', ['envoyee', 'acceptee']);
    return json(res, 200, { ok: true });
  }



  return json(res, 400, { error: 'Action inconnue' });
}
