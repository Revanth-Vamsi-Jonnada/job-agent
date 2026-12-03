// Scores a job against a CV profile. Runs in the browser (so the CV never has to be sent
// with a search) and in Node (the server uses `words` to filter feeds; tests use scoreJob).
// It is a fit estimate from skills, title and seniority signals, not a hiring probability.
(function (root) {
  const LEVEL_POS = /\b(graduate|grad|entry[- ]level|junior|new grad|early careers?|trainee|graduate scheme|graduate programme|graduate program|recent graduate)\b/i;
  const SENIOR = /\b(senior|sr\.?|lead|principal|staff|head of|manager|director|vp|vice president|chief)\b/i;
  const YEARS = /(\d{1,2})\s*\+?\s*(?:-\s*\d{1,2}\s*)?(?:years?|yrs?)(?:'|’)?\s+(?:of\s+)?(?:professional\s+|relevant\s+|industry\s+|commercial\s+|hands-on\s+|work\s+|proven\s+)?experience/i;
  const INTERN = /\b(intern|internship|placement|apprentice|apprenticeship|summer analyst|work experience|insight week|spring week)\b/i;
  const PHD = /\bph\.?d\b/i;
  const VISA = /(cannot|can't|can not|unable to|do not|don't|will not|won't|not able to)\s+(?:offer\s+|provide\s+|support\s+)?(?:visa\s+)?sponsor|no (?:visa )?sponsorship|without (?:the need for )?(?:visa )?sponsorship|not eligible for sponsorship/i;
  const CLOSED = /((?:vacancy|listing|job|posting|advert)(?: \([^)]*\))? has (?:now )?expired|^closed\b|no longer accepting|applications? (?:are|is) (?:now )?closed|position has been filled|job is no longer available|this job has expired)/i;

  // Words that describe level or are filler: a job matches a search without them ("junior data analyst" finds "Data Analyst").
  const FILLER = new Set(['junior', 'graduate', 'grad', 'senior', 'entry', 'level', 'lead', 'principal', 'trainee', 'intern', 'internship', 'associate', 'mid', 'staff', 'and', 'the', 'for', 'in', 'of', 'to', 'jobs', 'job', 'role', 'roles', 'remote', 'uk']);

  const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Whole-word match, so "AI" does not hit "paid" and "R" does not hit "role".
  const has = (text, term) => {
    const t = String(term || '').toLowerCase().trim();
    return Boolean(t) && new RegExp(`(?<![a-z0-9])${escRe(t)}(?![a-z0-9])`, 'i').test(text);
  };
  const words = q => String(q || '').toLowerCase().split(/[^a-z0-9+#.]+/).map(w => w.replace(/^\.+|\.+$/g, '')).filter(w => w.length > 1 && !FILLER.has(w));
  const labelFor = score => (score >= 70 ? 'High' : score >= 45 ? 'Medium' : 'Low');

  function scoreJob(job, profile, opts = {}) {
    const title = String(job.title || '');
    const text = [title, job.snippet].filter(Boolean).join('\n');
    const p = profile || {};
    const skills = [...new Set((p.skills || []).map(s => String(s).replace(/\(.*?\)/g, ' ').trim()).filter(Boolean))];
    const matched = skills.filter(s => has(text, s));
    const yrs = Number(p.yearsExperience) || 0;
    const reasons = [];
    const warnings = [];

    let score = skills.length ? 28 + (Math.min(matched.length, 8) / 8) * 36 : 40;
    if (matched.length) reasons.push(`Matches ${matched.length} of your skills`);

    const roles = [opts.query, ...(p.targetRoles || [])].map(words).filter(w => w.length);
    if (roles.some(w => w.every(x => has(title, x)))) { score += 10; reasons.push('Title fits your target role'); }

    if (SENIOR.test(title) && yrs < 5) { score -= 35; warnings.push('Senior-level title: likely needs more experience'); }
    else if (LEVEL_POS.test(text)) {
      if (yrs <= 2) { score += 15; reasons.push('Entry-level role'); }
      else if (yrs >= 6) { score -= 10; warnings.push('Entry-level role: may be below your experience'); }
    }
    const y = YEARS.exec(text);
    if (y) {
      const gap = Number(y[1]) - yrs;
      if (gap >= 3) { score -= 30; warnings.push(`Asks for ${y[1]}+ years' experience`); }
      else if (gap >= 1) { score -= 12; warnings.push(`Asks for ${y[1]}+ years' experience`); }
      else reasons.push(`Asks for ${y[1]}+ years: you have enough`);
    }
    if (INTERN.test(title)) { score -= 20; warnings.push('Internship / placement: often only for current students'); }
    if (PHD.test(title)) { score -= 15; warnings.push('PhD-level role'); }
    if (VISA.test(text)) {
      if (p.needsVisaSponsorship === true) { score -= 25; warnings.push('Employer says it cannot sponsor visas'); }
      else warnings.push('Employer says it cannot sponsor visas: check your right to work');
    }
    if (CLOSED.test(text)) { score -= 40; warnings.push('Listing looks closed or expired'); }

    score = Math.max(0, Math.min(100, Math.round(score)));
    return { score, label: labelFor(score), matched, reasons, warnings, confidence: String(job.snippet || '').length > 300 ? 'full' : 'snippet' };
  }

  const api = { scoreJob, labelFor, words, has };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.JobMatch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
