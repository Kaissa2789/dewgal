import { db, stripe, json, sendEmail, esc, bouton, flouUrl, trancheAge, DELAI_REPONSE_JOURS, SITE } from './_lib.js';

// Chaque matin (Vercel Cron) : demandes sans réponse → annulées + remboursées ; annonces expirées → retirées
export default async function handler(req, res) {
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`)
    return json(res, 401, { error: 'Non autorisé' });
  const sb = db();
  const now = new Date();
  const limite = new Date(now.getTime() - DELAI_REPONSE_JOURS * 86400000).toISOString();

  const { data: vieilles } = await sb.from('demandes').select('*').eq('status', 'envoyee').lt('paid_at', limite);
  for (const d of vieilles || []) {
    if (d.payment_intent) { try { await stripe().refunds.create({ payment_intent: d.payment_intent }); } catch (e) { console.error(e); } }
    await sb.from('demandes').update({ status: 'expiree' }).eq('id', d.id);
    await sendEmail({ to: d.email, subject: 'Votre demande Dewgal a expiré',
      html: `<p>Bonjour ${esc(d.prenom)},</p><p>Votre demande n'a pas reçu de réponse sous ${DELAI_REPONSE_JOURS} jours. Vous êtes intégralement remboursé·e (sous 5 à 10 jours).</p><p>D'autres annonces vous attendent sur Dewgal.</p>` });
  }
  const { data: expirees } = await sb.from('annonces').update({ status: 'expiree' }).eq('status', 'publiee').lt('expires_at', now.toISOString()).select('id');
  const unAn = new Date(now.getTime() - 365 * 86400000).toISOString();
  await sb.from('messages').delete().lt('created_at', unAn);
  let alertes = 0;
  try { alertes = await envoyerAlertes(sb, now); } catch (e) { console.error('alertes', e); }
  return json(res, 200, { alertes, demandesRemboursees: (vieilles || []).length, annoncesExpirees: (expirees || []).length });
}

// Email quotidien : les nouveaux profils des dernières 24 h qui correspondent (genre opposé + âges compatibles des deux côtés)
async function envoyerAlertes(sb, now) {
  const hier = new Date(now.getTime() - 86400000).toISOString();
  const { data: nouveaux } = await sb.from('annonces').select('*').eq('status', 'publiee').gte('published_at', hier);
  if (!nouveaux || !nouveaux.length) return 0;
  const { data: inscrits } = await sb.from('annonces').select('*').eq('status', 'publiee').gt('expires_at', now.toISOString());
  let envois = 0;
  for (const r of inscrits || []) {
    if (r.alertes === false || !r.email) continue;
    const [rmin, rmax] = trancheAge(r);
    const ok = nouveaux.filter((n) => {
      if (n.id === r.id || n.genre === r.genre) return false;
      const [nmin, nmax] = trancheAge(n);
      return n.age >= rmin && n.age <= rmax && r.age >= nmin && r.age <= nmax;
    }).slice(0, 5);
    if (!ok.length) continue;
    const fiches = ok.map((n) => {
      const ident = [n.origine && 'Origine ' + n.origine, n.religion].filter(Boolean).map(esc).join(' · ');
      const desc = esc((n.description || '').slice(0, 140)) + ((n.description || '').length > 140 ? '…' : '');
      const img = n.flou_path ? `<img src="${flouUrl(n.flou_path)}" alt="" width="120" style="display:block;width:120px;height:120px;object-fit:cover;border-radius:6px;margin-bottom:10px">` : '';
      return `<div style="border-top:1px solid #e3b3b0;padding:18px 0">${img}<p style="margin:0;font-size:18px"><b>${esc(n.prenom)}, ${n.age} ans</b></p>${ident ? `<p style="margin:4px 0;color:#7a5a5a">${ident}</p>` : ''}<p style="margin:8px 0;font-style:italic">« ${desc} »</p>${bouton(`${SITE}/annonces.html?n=${n.id}`, n.genre === 'elle' ? 'Voir son annonce' : 'Voir son annonce')}</div>`;
    }).join('');
    const titre = ok.length > 1 ? `💍 ${ok.length} nouveaux profils pour vous sur Dewgal` : `💍 Un nouveau profil pour vous sur Dewgal`;
    const stop = r.edit_token ? `<p style="font-size:12px;color:#999;margin-top:24px">Vous recevez cet email car votre annonce N°${r.id} est en ligne sur Dewgal. <a href="${SITE}/api/alertes?t=${r.edit_token}" style="color:#999">Ne plus recevoir ces emails</a></p>` : '';
    await sendEmail({ to: r.email, subject: titre,
      html: `<p>Bonjour ${esc(r.prenom)},</p><p>${ok.length > 1 ? 'De nouveaux profils correspondent' : 'Un nouveau profil correspond'} à ce que vous recherchez :</p>${fiches}${stop}` });
    envois++;
  }
  return envois;
}
