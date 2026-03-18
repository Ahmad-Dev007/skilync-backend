import { NextRequest, NextResponse } from 'next/server';

// ── Helpers ──────────────────────────────────────────────────────────────────
function uid() { return Math.random().toString(36).slice(2, 8); }

function extractEmail(text: string): string {
  return text.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i)?.[0] ?? '';
}

function extractPhone(text: string): string {
  // Match phone numbers but avoid matching years (4 isolated digits)
  const m = text.match(/(?:\+?\d[\d\s\-().]{6,16}\d)/g) ?? [];
  return m.find(p => p.replace(/\D/g, '').length >= 7) ?? '';
}

function extractLinkedIn(text: string): string {
  return text.match(/linkedin\.com\/in\/[\w%-]+/i)?.[0] ?? '';
}

function extractWebsite(text: string): string {
  const m = text.match(/(?:https?:\/\/)?(?:www\.)?([a-zA-Z0-9-]+\.(?:com|io|dev|net|org|co)(?:\/[\w.-]*)?)/g) ?? [];
  const skip = ['linkedin.com', 'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'github.com'];
  // Prefer non-github, but return github if nothing else
  return m.find(u => !skip.some(s => u.toLowerCase().includes(s)))
      ?? m.find(u => !['gmail','yahoo','hotmail','outlook','linkedin'].some(s => u.toLowerCase().includes(s)))
      ?? '';
}

function extractGithub(text: string): string {
  return text.match(/github\.com\/[\w-]+/i)?.[0] ?? '';
}

// Split text into lines and remove empties
function lines(text: string): string[] {
  return text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
}

// Normalise a line for keyword matching
function norm(line: string): string {
  return line.toLowerCase().replace(/[^a-z\s]/g, ' ').trim();
}

// De-space spaced-out text like "S K I L L S" → "SKILLS"
// Also handles "C a s h i e r / S u p e r v i s o r" → "Cashier/Supervisor"
// This is a common PDF artifact where each character is individually spaced
function deSpace(line: string): string {
  // Match single chars (letters or /) separated by spaces
  if (/^[A-Za-z\/]( [A-Za-z\/])+$/.test(line.trim())) {
    return line.replace(/ /g, '');
  }
  return line;
}

// Pre-process raw PDF text to fix common artifacts
function preprocessText(text: string): string {
  return text
    // Join hyphenated line breaks (e.g., "Ser-\nvice" → "Service", "Profi-\nciency" → "Proficiency")
    .replace(/(\w)-\s*\n\s*(\w)/g, '$1$2')
    // Form feeds to newlines
    .replace(/\f/g, '\n')
    // Multiple spaces to one (but preserve newlines)
    .replace(/[ \t]+/g, ' ')
    .trim();
}

// All known section heading keywords
const ALL_SECTION_KEYWORDS = [
  'experience', 'work experience', 'professional experience', 'employment',
  'career history', 'employment history', 'work history',
  'education', 'academic background', 'academic qualifications', 'qualifications',
  'skills', 'technical skills', 'core skills', 'key skills', 'competencies',
  'core competencies', 'technologies', 'tech stack', 'tools',
  'certifications', 'certificates', 'licenses', 'awards', 'achievements',
  'languages', 'language skills', 'language proficiency',
  'summary', 'professional summary', 'profile', 'objective', 'about', 'about me',
  'career objective', 'professional profile',
  'projects', 'key projects', 'publications', 'references', 'interests',
  'hobbies', 'personal interests', 'extracurricular',
  'personal information', 'personal details', 'contact', 'contact information',
  'additional information', 'activities', 'volunteer', 'volunteering',
  'training', 'courses', 'professional development',
  'clinical experience',
];

// Single-word section keywords that are "ambiguous" — they can appear as regular words
// mid-content (e.g. "Skills" in "Computer Skills", "Summary" in a sentence)
// For these, require ALL_CAPS or colon to confirm they're headings
const AMBIGUOUS_SINGLE_WORD_HEADINGS = new Set([
  'skills', 'tools', 'summary', 'profile', 'about', 'contact',
  'references', 'technologies', 'competencies', 'employment',
  'qualifications', 'publications', 'activities', 'training', 'courses',
]);

function isSectionHeading(line: string): boolean {
  const de = deSpace(line);
  const n = norm(de);
  const matched = ALL_SECTION_KEYWORDS.find(k => n === k || n === k + ':' || n === k + 's');
  if (!matched) return false;
  // Multi-word headings are always recognized (e.g. "PROFESSIONAL EXPERIENCE", "Career Objective")
  const wordCount = de.trim().split(/\s+/).length;
  if (wordCount > 1) return true;
  // Single-word headings: check if ambiguous
  if (AMBIGUOUS_SINGLE_WORD_HEADINGS.has(matched)) {
    // Only recognize if ALL_CAPS or ends with colon (clear heading signal)
    const isAllCaps = de === de.toUpperCase() && /[A-Z]/.test(de);
    const hasColon = de.trim().endsWith(':');
    return isAllCaps || hasColon;
  }
  // Unambiguous single-word headings (hobbies, education, experience, languages, etc.)
  // are always recognized regardless of capitalization
  return true;
}

// Find the index of a section heading
function findSection(ls: string[], keywords: string[]): number {
  for (let i = 0; i < ls.length; i++) {
    const original = deSpace(ls[i]);
    const n = norm(original);
    const nClean = n.replace(/:$/, '').trim();
    if (keywords.some(k => {
      return nClean === k || nClean === k + 's' ||
             nClean.startsWith(k + ' ') || nClean === 'professional ' + k ||
             nClean === 'clinical ' + k || nClean === 'work ' + k ||
             nClean === 'career ' + k;
    })) return i;
  }
  return -1;
}

// Extract lines belonging to a section (until next known section heading)
function getSectionLines(ls: string[], startIdx: number): string[] {
  const result: string[] = [];
  for (let i = startIdx + 1; i < ls.length; i++) {
    if (isSectionHeading(ls[i])) break;
    result.push(ls[i]);
  }
  return result;
}

// Detect if a line looks like a date range
function isDateLine(line: string): boolean {
  if (!/\d{4}/.test(line)) return false;
  return /[–—\-]|to\b|present|current|till\s*now/i.test(line) ||
    /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(line) ||
    /^\d{4}\s*[–—\-]/.test(line) ||
    /^\d{2}\/\d{4}/.test(line);  // "05/2024-" format
}

// Detect if a line is a pure date (no other content)
function isPureDateLine(line: string): boolean {
  // Matches things like "2024-04", "05/2024-04/2025", "2024 – Present", etc.
  return /^[\d\s\-–—\/]+(?:present|current|till\s*now)?$/i.test(line.trim()) && /\d{4}/.test(line);
}

function parseDateRange(text: string): { startDate: string; endDate: string; current: boolean } {
  const current = /present|current|now/i.test(text);
  const dates = text.match(/(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*)?\d{4}/gi) ?? [];
  // Also handle MM/YYYY format
  const mmYyyy = text.match(/\d{2}\/\d{4}/g) ?? [];
  if (dates.length === 0 && mmYyyy.length > 0) {
    return {
      startDate: mmYyyy[0] ?? '',
      endDate: current ? '' : (mmYyyy[1] ?? ''),
      current,
    };
  }
  return {
    startDate: dates[0]?.trim() ?? '',
    endDate: current ? '' : (dates[1]?.trim() ?? ''),
    current,
  };
}

// ── Name extraction ───────────────────────────────────────────────────────────
function extractName(ls: string[]): string {
  for (const l of ls.slice(0, 10)) {
    // Skip obvious non-names
    if (l.match(/[@\d]/)) continue;           // has email char or digit
    if (/http|www\./i.test(l)) continue;      // URL
    if (isSectionHeading(l)) continue;        // section header
    if (l.length > 50) continue;              // too long
    // Skip education/qualification terms
    if (/^(matric|matriculation|intermediate|fsc|o[\s-]?level|a[\s-]?level|hssc|ssc|secondary|higher secondary|grade\s+\d|class\s+\d|ics|bsc|bs\s)/i.test(l)) continue;
    // Skip location-like lines
    if (/islamabad|karachi|lahore|rawalpindi|pakistan|india|uk|usa/i.test(l) && l.length < 50) continue;
    // Skip lines with separators (contact info lines)
    if (/[|•·,]/.test(l) && l.length > 20) continue;
    const words = l.split(/\s+/);
    if (words.length < 1 || words.length > 5) continue;
    // All words should be mostly alphabetic (allow . for suffixes like Dr., Jr.)
    if (words.every(w => /^[A-Za-z.'-]{2,}$/.test(w))) {
      return l;
    }
  }
  return '';
}

// ── Title extraction ──────────────────────────────────────────────────────────
function extractTitle(ls: string[], nameIdx: number): string {
  // Common title keywords
  const titleKeywords = /engineer|developer|designer|manager|analyst|consultant|scientist|architect|director|officer|specialist|coordinator|administrator|nurse|doctor|physician|teacher|professor|lawyer|attorney|accountant|writer|editor|marketer|recruiter|hr|cto|ceo|cfo|vp|lead|head|senior|junior|associate|intern|cashier|supervisor|representative|clerk|operator|technician|assistant/i;

  // Terms that should NEVER be a title (education/qualification terms)
  const skipTerms = /^(matric|matriculation|intermediate|fsc|o[\s-]?level|a[\s-]?level|hssc|ssc|secondary|higher secondary|grade\s+\d|class\s+\d|ics\s|10th|12th|bsc|mbbs|fcps|diploma)/i;

  for (let i = nameIdx + 1; i < Math.min(nameIdx + 8, ls.length); i++) {
    const l = ls[i];
    if (l.match(/[@\d]{3,}/)) continue;
    if (/http|www\./i.test(l)) continue;
    if (isSectionHeading(l)) break;
    if (l.length > 80) continue;
    // Skip education terms
    if (skipTerms.test(l)) continue;
    // Skip location-like lines
    if (/islamabad|karachi|lahore|rawalpindi|pakistan|india|uk|usa/i.test(l) && l.length < 50) continue;
    // Skip pure phone numbers
    if (/^\+?[\d\s\-().]+$/.test(l)) continue;
    // Skip address lines
    if (/house|street|road|avenue|block|sector|area/i.test(l)) continue;

    if (titleKeywords.test(l)) return l;
    // Short clean line that's not contact info
    if (l.length > 5 && l.length < 60 && !/[|•·,]/.test(l) && !/^[\d\s\-+()]+$/.test(l)) {
      return l;
    }
  }
  return '';
}

// ── Location extraction ───────────────────────────────────────────────────────
function extractLocation(text: string): string {
  // Pattern 1: "City, Country" or "City, ST" (two-letter state)
  const cityCountry = text.match(/\b([A-Z][a-z]+(?: [A-Z][a-z]+)*),\s*(Pakistan|India|USA|UK|Canada|Australia|Germany|UAE|France|Italy|Spain|Netherlands|Sweden|Singapore|Bangladesh|Sri Lanka|Nigeria|Kenya|[A-Z][a-z]+(?: [A-Z][a-z]+)*)\b/);
  if (cityCountry) return cityCountry[0];

  // Pattern 2: "City, ST" (US state abbrev)
  const cityState = text.match(/\b([A-Z][a-z]+(?: [A-Z][a-z]+)*),\s*([A-Z]{2})\b/);
  if (cityState && !['NO', 'IN', 'AT'].includes(cityState[2])) return cityState[0]; // skip false positives

  // Pattern 3: known cities
  const cityMatch = text.match(/\b(Islamabad|Rawalpindi|Karachi|Lahore|New York|San Francisco|London|Berlin|Paris|Toronto|Sydney|Mumbai|Delhi|Bangalore|Hyderabad|Dubai|Singapore|Remote|Chicago|Boston|Seattle|Austin|Amsterdam|Copenhagen)\b/i);
  if (cityMatch) return cityMatch[0];

  return '';
}

// ── Experience parser ─────────────────────────────────────────────────────────
function parseExperiences(sectionLines: string[]) {
  const exps: any[] = [];
  let current: any = null;
  let descLines: string[] = [];

  const flush = () => {
    if (current) {
      current.description = descLines
        .filter(l => l.length > 2 && !isDateLine(l))
        .map(l => l.replace(/^[•\-–—*▪►✓▸]\s*/, '• '))
        .slice(0, 8) // max 8 bullets per role
        .join('\n')
        .trim();
      exps.push({ ...current });
    }
    current = null;
    descLines = [];
  };

  for (const line of sectionLines) {
    if (isDateLine(line)) {
      if (current) {
        // If current entry already has dates, this new date means a new job is starting
        // Flush the current entry before applying new dates
        if (current.startDate) {
          flush();
          // Store the date for the next entry to pick up
          // We'll create a temporary pending date context
        } else {
          const dates = parseDateRange(line);
          current.startDate = dates.startDate;
          current.endDate = dates.endDate;
          current.current = dates.current;
        }
      }
      // Store pending date if no current (or if we just flushed)
      if (!current) {
        const dates = parseDateRange(line);
        // Create a stub to hold the dates, will be filled when title appears
        current = { id: uid(), title: '', company: '', startDate: dates.startDate, endDate: dates.endDate, current: dates.current, description: '' };
      }
      continue;
    }

    // "Title at/@ Company"
    const atMatch = line.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i);
    // "Title | Company" or "Company | Title"
    const pipeMatch = line.match(/^(.+?)\s*[|]\s*(.+)$/);
    // Short clean line = likely a new role heading
    const isHeadingLike = line.length < 80 && !/^[•\-–—*▪►✓▸]/.test(line) && !/^\d+\./.test(line);

    if (atMatch) {
      flush();
      current = { id: uid(), title: atMatch[1].trim(), company: atMatch[2].trim(), startDate: '', endDate: '', current: false, description: '' };
    } else if (pipeMatch) {
      flush();
      current = { id: uid(), title: pipeMatch[1].trim(), company: pipeMatch[2].trim(), startDate: '', endDate: '', current: false, description: '' };
    } else if (current && !current.title && isHeadingLike) {
      // Fill in title for a date-first entry (date was seen before title)
      current.title = line;
    } else if (!current && isHeadingLike) {
      flush();
      current = { id: uid(), title: line, company: '', startDate: '', endDate: '', current: false, description: '' };
    } else if (current && !current.company && isHeadingLike && line !== current.title && line.length < 60) {
      current.company = line;
    } else {
      descLines.push(line);
    }
  }
  flush();

  return exps.filter(e => e.title || e.company).slice(0, 6);
}

// ── Education parser ──────────────────────────────────────────────────────────
function parseEducations(sectionLines: string[]) {
  const edus: any[] = [];
  let current: any = null;

  const flush = () => { if (current) edus.push({ ...current }); current = null; };

  for (const line of sectionLines) {
    if (isDateLine(line)) {
      if (current) {
        const d = parseDateRange(line);
        current.startDate = d.startDate;
        current.endDate = d.endDate;
      }
      continue;
    }

    const degreeMatch = line.match(/\b(b\.?s\.?|b\.?a\.?|b\.?e\.?|m\.?s\.?|m\.?a\.?|m\.?eng\.?|ph\.?d\.?|mba|bsc|bca|bba|msc|mca|mtech|btech|bachelor|master|doctor|associate|diploma|hnd|matric|matriculation|intermediate|hssc|ssc|ics|fsc|fcps|mbbs)\b/i);
    if (degreeMatch) {
      flush();
      const raw = degreeMatch[0];
      const degree = raw.toUpperCase().replace(/\./g, '').replace(/BTECH/,'B.Tech').replace(/MTECH/,'M.Tech').replace(/BSC/,'BSc').replace(/MSC/,'MSc');
      const field = line.replace(new RegExp(raw, 'i'), '').replace(/\bin\b/i, '').replace(/[,;]/g, '').trim();
      current = { id: uid(), school: '', degree, field, startDate: '', endDate: '', gpa: '' };
      const gpa = line.match(/(?:gpa|cgpa|grade)[:\s]+([A-Z\d+.\/]+)/i)?.[1];
      if (gpa) current.gpa = gpa;
    } else if (line.length < 100 && !line.startsWith('•')) {
      if (!current) {
        current = { id: uid(), school: line, degree: '', field: '', startDate: '', endDate: '', gpa: '' };
      } else if (!current.school) {
        current.school = line;
      } else if (!current.gpa) {
        // Check if it's a grade line
        const gradeMatch = line.match(/grade[:\s]+([A-Z\d+.\/]+)/i);
        if (gradeMatch) current.gpa = gradeMatch[1];
      }
    }
  }
  flush();
  return edus.filter(e => e.school || e.degree).slice(0, 4);
}

// ── Skills parser ─────────────────────────────────────────────────────────────
function parseSkills(sectionLines: string[]) {
  const raw: string[] = [];
  for (const line of sectionLines) {
    // Skip if this line IS a section heading
    if (isSectionHeading(line)) continue;
    // Skip pure date lines
    if (isDateLine(line)) continue;
    // Skip pure number/date strings like "2024-04"
    if (isPureDateLine(line)) continue;

    const parts = line
      .split(/[,|•·;\/\n]/)
      .map(s => s.replace(/^[-–—*▪►✓▸\s]+/, '').replace(/\s+/g, ' ').trim())
      .filter(s => {
        if (s.length < 2 || s.length > 40) return false;
        if (/^\d/.test(s)) return false; // starts with digit (date/number)
        if (isSectionHeading(s)) return false;
        // Filter proficiency level words (belong in languages section)
        if (/^(proficiency|native|fluent|advanced|intermediate|beginner|basic|professional|elementary|mother\s+tongue)$/i.test(s)) return false;
        // Filter section name words
        // Filter section heading words and common non-skill words
        if (/^(hobbies|languages|references|awards|projects|skills|experience|education|objective|summary|contact|certifications|activities|interests|proficiency)$/i.test(s)) return false;
        return true;
      });
    raw.push(...parts);
  }
  return [...new Set(raw)].slice(0, 18).map(name => ({ id: uid(), name, level: 4 }));
}

// ── Languages parser ──────────────────────────────────────────────────────────
function parseLanguages(sectionLines: string[]) {
  const langs: any[] = [];

  // Separate pure language names from proficiency-containing lines
  // Some PDFs split them: "Urdu\nNative Proficiency" as separate lines
  const profWords = /\b(native|fluent|advanced|intermediate|beginner|basic|professional|elementary|mother tongue)\b/i;
  const isProfLine = (l: string) => profWords.test(l) && l.replace(profWords, '').replace(/\s+/g, '').length < 12;
  const isLanguageName = (l: string) => /^[A-Za-z\s]{2,25}$/.test(l) && !isSectionHeading(l) && !isDateLine(l) && !isProfLine(l);

  // Try paired approach first: [LangName, ProfLine, LangName, ProfLine, ...]
  const nameLinesIdx: number[] = [];
  const profLinesIdx: number[] = [];
  sectionLines.forEach((l, i) => {
    if (isSectionHeading(l) || isDateLine(l)) return;
    if (isLanguageName(l)) nameLinesIdx.push(i);
    else if (isProfLine(l)) profLinesIdx.push(i);
  });

  // If we have equal counts of names and proficiency lines, pair them up
  if (nameLinesIdx.length > 0 && nameLinesIdx.length === profLinesIdx.length) {
    for (let i = 0; i < nameLinesIdx.length; i++) {
      const name = sectionLines[nameLinesIdx[i]].trim();
      const profLine = sectionLines[profLinesIdx[i]];
      const profMatch = profLine.match(profWords);
      const prof = profMatch?.[1] ?? 'Fluent';
      langs.push({ id: uid(), name, proficiency: prof.charAt(0).toUpperCase() + prof.slice(1).toLowerCase() });
    }
    return langs.slice(0, 6);
  }

  // Fallback: parse each line normally
  for (const line of sectionLines) {
    if (isSectionHeading(line)) continue;
    if (isDateLine(line)) continue;
    // Skip pure proficiency-level lines (they were meant to pair with a name line)
    if (isProfLine(line) && !isLanguageName(line.replace(profWords, '').trim())) continue;

    const parts = line.split(/[,|;•·]/).map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
      const profMatch = part.match(profWords);
      const name = part
        .replace(profWords, '')
        .replace(/[-–:()]/g, '').trim();
      if (name.length > 1 && name.length < 30 && /^[A-Za-z\s]+$/.test(name)) {
        const prof = profMatch?.[1] ?? 'Fluent';
        langs.push({ id: uid(), name: name.trim(), proficiency: prof.charAt(0).toUpperCase() + prof.slice(1).toLowerCase() });
      }
    }
  }
  return langs.slice(0, 6);
}

// ── Certs parser ──────────────────────────────────────────────────────────────
function parseCertificates(sectionLines: string[]) {
  return sectionLines
    .filter(l => l.length > 3 && !isDateLine(l) && !/^http/i.test(l))
    .slice(0, 8)
    .map(name => ({
      id: uid(),
      name: name.replace(/^[•\-–*▪►✓▸]\s*/, '').trim(),
      issuer: '',
      date: '',
    }));
}

// ── CORS preflight ────────────────────────────────────────────────────────────
export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  try {
    const { text } = await req.json() as { text: string };
    if (!text || text.length < 20) return NextResponse.json({ error: 'No text provided' }, { status: 400 });

    // Pre-process: fix PDF artifacts (hyphenated line breaks, spaced-out chars, etc.)
    const processedText = preprocessText(text);

    // Build lines array, de-spacing any spaced-out text (common Canva/PDF artifact)
    // "S K I L L S" → "SKILLS", "C a s h i e r" → "Cashier"
    const ls = lines(processedText).map(l => deSpace(l));

    // ── Personal info ──
    const email    = extractEmail(processedText);
    const phone    = extractPhone(processedText);
    const linkedin = extractLinkedIn(processedText);
    const github   = extractGithub(processedText);
    const website  = extractWebsite(processedText) || (github ? github : '');
    const location = extractLocation(processedText);

    // Name: first line that looks like a human name
    const name = extractName(ls);
    const nameIdx = name ? ls.indexOf(name) : 0;

    // Title: first professional-looking line after the name
    const title = extractTitle(ls, nameIdx);

    // ── Find section boundaries ──
    const summaryIdx = findSection(ls, ['summary', 'professional summary', 'profile', 'objective', 'about me', 'about', 'career objective', 'professional profile']);
    const expIdx     = findSection(ls, ['experience', 'work experience', 'professional experience', 'employment', 'employment history', 'career history', 'work history', 'clinical experience']);
    const eduIdx     = findSection(ls, ['education', 'academic background', 'academic qualifications', 'qualifications', 'academics']);
    const skillsIdx  = findSection(ls, ['skills', 'technical skills', 'core competencies', 'key skills', 'competencies', 'technologies', 'tech stack', 'tools', 'core skills']);
    const langIdx    = findSection(ls, ['languages', 'language skills', 'language proficiency']);
    const certIdx    = findSection(ls, ['certifications', 'certificates', 'licenses', 'awards', 'achievements', 'accomplishments']);

    // ── Parse each section ──
    const summaryLines = summaryIdx >= 0 ? getSectionLines(ls, summaryIdx) : [];
    const summary = summaryLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 600);

    const experiences  = expIdx     >= 0 ? parseExperiences(getSectionLines(ls, expIdx))   : [];
    const educations   = eduIdx     >= 0 ? parseEducations(getSectionLines(ls, eduIdx))     : [];
    const skills       = skillsIdx  >= 0 ? parseSkills(getSectionLines(ls, skillsIdx))      : [];
    const languages    = langIdx    >= 0 ? parseLanguages(getSectionLines(ls, langIdx))     : [];
    const certificates = certIdx    >= 0 ? parseCertificates(getSectionLines(ls, certIdx))  : [];

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    return NextResponse.json({
      personal: { name, title, email, phone, location, website, linkedin },
      summary,
      experiences,
      educations,
      skills,
      languages,
      certificates,
    }, { headers: corsHeaders });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
