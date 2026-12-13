import { db, stripe, json, sendEmail, bouton, esc, addDays, dateAppel, SITE, DELAI_REPONSE_JOURS } from './_lib.js';

export const config = { api: { bodyParser: false } };

async function rawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

// POST /api/stripe-webhook ← Stripe nous prévient quand un paiement est réussi
export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Méthode non autorisée' });
  let event;
  try {
    event = stripe().webhooks.constructEvent(await rawBody(req), req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return json(res, 400, { error: 'Signature invalide' });
  }
  if (event.type !== 'checkout.session.completed') return json(res, 200, { ok: true });

  const s = event.data.object;
  if (s.payment_status !== 'paid' && s.payment_status !== 'no_payment_required') return json(res, 200, { ok: true });
  const { type, id } = s.metadata || {};
  const sb = db();
  const now = new Date().toISOString();

  if (type === 'annonce') {
    const { data: a } = await sb.from('annonces')
      .update({ status: 'a_verifier', paid_at: now, payment_intent: s.payment_intent })
      .eq('id', id).eq('status', 'attente_paiement').select('*').single();
    if (a) {
      await sendEmail({
        to: a.email,
        subject: 'Votre annonce Dewgal est en cours de vérification',
        html: `<p>Bonjour ${esc(a.prenom)},</p><p>Merci, votre paiement est bien reçu. Votre annonce va être relue par une vraie personne sous 48 h. Vous recevrez un email dès qu'elle sera en ligne.</p><p>Si elle n'est pas validée, vous serez remboursé·e intégralement.</p>`,
      });
      if (process.env.ADMIN_EMAIL)
        await sendEmail({
          to: process.env.ADMIN_EMAIL,
          subject: `Nouvelle annonce à vérifier · ${a.prenom}, ${a.age} ans`,
          html: `<p>Une nouvelle annonce (${a.formule === 'une' ? 'À la une, 29 €' : '19 €'}) attend ta validation.</p>${bouton(`${SITE}/admin.html`, 'Ouvrir l\'admin')}`,
        });
    }
  }

  if (type === 'demande') {
    const { data: d } = await sb.from('demandes')
      .update({ status: 'envoyee', paid_at: now, payment_intent: s.payment_intent })
      .eq('id', id).eq('status', 'attente_paiement').select('*').single();
    if (d) {
      const { data: a } = await sb.from('annonces').select('id, prenom, email').eq('id', d.annonce_id).single();
      const base = `${SITE}/api/repondre?t=${d.token}`;
      await sendEmail({
        to: a.email,
        subject: `${d.prenom}, ${d.age} ans, souhaite faire votre connaissance`,
        html: `<p>Bonjour ${esc(a.prenom)},</p>
<p>Une personne a lu votre annonce N°${a.id} sur Dewgal et souhaite faire votre connaissance :</p>
<p style="border-left:2px solid #e3b3b0;padding-left:14px"><strong>${esc(d.prenom)}, ${d.age} ans</strong><br>${esc(d.message).replace(/\n/g, '<br>')}</p>
<p>Si vous acceptez, vous découvrirez sa photo et une conversation privée s'ouvrira entre vous sur Dewgal. Vos coordonnées restent cachées tant que vous ne décidez pas de les partager. Si vous refusez, la personne est prévenue avec délicatesse.</p>
${bouton(`${base}&r=oui`, 'J\'accepte la mise en relation')}
<p><a href="${base}&r=non" style="color:#cdbfae">Je préfère refuser</a></p>
<p style="font-size:13px;color:#cdbfae">Sans réponse sous ${DELAI_REPONSE_JOURS} jours, la demande sera annulée.</p>`,
      });
      if (process.env.ADMIN_EMAIL)
        await sendEmail({ to: process.env.ADMIN_EMAIL, subject: `Nouvelle demande · ${d.prenom}, ${d.age} ans → ${a.prenom} (N°${a.id})`,
          html: `<p>${esc(d.prenom)} (${esc(d.email)}) a payé 9,90 € pour rencontrer ${esc(a.prenom)} (annonce N°${a.id}). L'email « J'accepte / Je refuse » vient de partir.</p>` });
      await sendEmail({
        to: d.email,
        subject: 'Votre demande a bien été transmise',
        html: `<p>Bonjour ${esc(d.prenom)},</p><p>Votre demande a été transmise à ${esc(a.prenom)} (annonce N°${a.id}). Vous serez prévenu·e par email de sa réponse.</p><p>Sans réponse sous ${DELAI_REPONSE_JOURS} jours, vous serez remboursé·e automatiquement.</p>`,
      });
    }
  }
  if (type === 'appel') {
    const { data: c } = await sb.from('creneaux')
      .update({ statut: 'reserve', paid_at: now, payment_intent: s.payment_intent, hold_until: null })
      .eq('id', id).eq('statut', 'attente').select('*').maybeSingle();
    if (c) {
      const quand = dateAppel(c.debut);
      await sendEmail({ to: c.email, subject: `Votre appel Dewgal est réservé · ${quand}`,
        html: `<p>Bonjour ${esc(c.prenom)},</p><p>Votre appel conseil de 20 minutes est confirmé :</p><p style="font-size:18px"><strong>${esc(quand)}</strong></p><p>Nous vous appellerons au <strong>${esc(c.telephone)}</strong>. Soyez disponible quelques minutes avant, dans un endroit calme.</p><p style="font-size:13px;color:#cdbfae">Besoin d'annuler ? Répondez à cet email au moins 24 h avant l'appel : vous serez remboursé·e. Moins de 24 h avant, l'appel n'est pas remboursé.</p>` });
      if (process.env.ADMIN_EMAIL)
        await sendEmail({ to: process.env.ADMIN_EMAIL, subject: `📞 Appel réservé · ${c.prenom} · ${quand}`,
          html: `<p><strong>${esc(c.prenom)}</strong> a réservé (20 € payés) :</p><p><strong>${esc(quand)}</strong></p><p>📞 ${esc(c.telephone)}<br>✉️ ${esc(c.email)}</p><p>Objet : « ${esc(c.objet || '—')} »</p>` });
    } else {
      // paiement arrivé après expiration du créneau ou créneau déjà pris : on rembourse
      if (s.payment_intent) { try { await stripe().refunds.create({ payment_intent: s.payment_intent }); } catch (e) { console.error(e); } }
      if (process.env.ADMIN_EMAIL) await sendEmail({ to: process.env.ADMIN_EMAIL, subject: '⚠️ Appel remboursé automatiquement', html: `<p>Un paiement d'appel (créneau ${esc(id)}) est arrivé alors que le créneau n'était plus disponible : il a été remboursé.</p>` });
    }
  }
  return json(res, 200, { ok: true });
}
