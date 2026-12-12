// The DistroKid recipe's in-page steps (server/lib/distrokidForm.js) run in the
// browser through page.evaluate, so they are tested here, against a fixture of
// the upload form's fields (#10337), in the client's DOM environment.
import { describe, it, expect, beforeEach } from 'vitest';
import { discloseDistrokidAi, fillDistrokidChecks, fillDistrokidFields, setDistrokidArtist, untickDistrokidExtras } from '../../../server/lib/distrokidForm.js';

const radios = (name, values) => values.map((v) => `<label><input type="radio" name="${name}" value="${v}">${v}</label>`).join('');
const options = (values) => values.map((v) => `<option value="${v}">${v}</option>`).join('');
const range = (n) => Array.from({ length: n }, (_, i) => String(i));

const FORM = `
  <label><input type="checkbox" name="extras" value="socialmediapack" id="socialmediapack" checked>Social Media Pack</label>
  ${radios('previouslyReleased_ab12', ['0', '1'])}
  <input type="checkbox" id="checkboxPreserveNonStandardCaps">
  <div hidden>${radios('spotifyArtistID', ['new'])}</div>
  <div>${radios('spotifyArtistID', ['', 'new'])}</div>
  <select name="appleArtistID"><option value="">Pick</option><option value="new">New profile</option></select>
  ${radios('googleArtistID', ['new'])}${radios('instagramProfileArtistID', ['new'])}${radios('facebookProfileArtistID', ['new'])}
  <select id="language">${options(['', 'English', 'Spanish'])}</select>
  <select id="genrePrimary">${options(['', 'Alternative', 'Electronic', 'Pop'])}</select>
  <select id="genreSecondary">${options(['', 'Alternative', 'Electronic', 'Pop'])}</select>
  <input id="albumTitleInput" name="albumtitle">
  ${radios('feat_cd34', ['0', '1'])}${radios('version_cd34', ['', 'Radio Edit'])}${radios('dolby_1', ['0', '1'])}
  ${radios('coversong_cd34', ['0', '1'])}${radios('cleaned_cd34', ['0', '1'])}${radios('instrumental_cd34', ['0', '1'])}
  <div class="songwriter">
    <select><option>Music</option><option>Lyrics</option><option>Music and lyrics</option></select>
    <input name="songwriter_real_name_first1"><input name="songwriter_real_name_last1">
  </div>
  <div class="preview">${radios('previewStart_1', ['no', 'yes'])}<select><option value=""></option>${options(range(10))}</select><select>${options(range(60))}</select></div>
  <select id="track-1-performer-1-role">${options(['', 'Vocals', 'Synthesizer'])}</select><input id="track-1-performer-1-name">
  <select id="track-1-producer-1-role">${options(['', 'Producer', 'Mixing Engineer'])}</select><input id="track-1-producer-1-name">
  ${radios('ai_gate_cd34', ['0', '1'])}
  <label><input type="checkbox" name="ai_lyrics_cd34">Lyrics</label>
  <label><input type="checkbox" name="ai_music_cd34">Music</label>
  <label><input type="checkbox" name="ai_audio_cd34" value="full">All of the audio</label>
  <label><input type="checkbox" name="ai_audio_cd34" value="partial">Part of the audio</label>
  ${radios('ai_partial_audio_type_cd34', ['vocals', 'instruments'])}
  <label><input type="checkbox" name="extras" value="legacy" checked>Leave a Legacy</label>
  <label><input type="checkbox" name="extras" value="distrovid">DistroVid</label>
`;

const PLAN = {
  albumTitle: 'Example Song', language: 'English', genre: 'Electronic', secondaryGenre: 'Pop', preserveCaps: true,
  newArtistProfile: true, instrumental: false, songwriterRole: 'Music and lyrics', previewStart: { min: 1, sec: 5 },
  credits: { performer: 'Alice Example', performerRole: 'Vocals', producer: 'Alice Example' },
};
const $ = (sel) => document.querySelector(sel);
const checked = (name) => document.querySelector(`input[name^="${name}"]:checked`)?.value;

describe('DistroKid form recipe', () => {
  beforeEach(() => { document.body.innerHTML = FORM; });

  it('answers every release and track question PortOS knows from the song', () => {
    const { missed } = fillDistrokidFields(PLAN);
    expect(missed).toEqual([]);
    expect(checked('previouslyReleased_')).toBe('0');
    expect($('#checkboxPreserveNonStandardCaps').checked).toBe(true);
    // The shown variant of a profile question is the one answered.
    expect([...document.querySelectorAll('input[name=spotifyArtistID][value=new]')].map((r) => r.checked)).toEqual([false, true]);
    expect($('select[name=appleArtistID]').value).toBe('new');
    expect([$('#language').value, $('#genrePrimary').value, $('#genreSecondary').value, $('#albumTitleInput').value]).toEqual(['English', 'Electronic', 'Pop', 'Example Song']);
    expect(['feat_', 'version_', 'dolby_', 'coversong_', 'cleaned_', 'instrumental_'].map(checked)).toEqual(['0', '', '0', '0', '0', '0']);
    expect($('.songwriter select').value).toBe('Music and lyrics');
    expect(checked('previewStart_')).toBe('yes');
    expect([...document.querySelectorAll('.preview select')].map((s) => s.value)).toEqual(['1', '5']);
    expect([$('#track-1-performer-1-name').value, $('#track-1-performer-1-role').value, $('#track-1-producer-1-name').value, $('#track-1-producer-1-role').value])
      .toEqual(['Alice Example', 'Vocals', 'Alice Example', 'Producer']);
  });

  it('reports a field the form no longer has instead of failing', () => {
    $('#genrePrimary').remove();
    $('#track-1-producer-1-name').remove();
    const { missed } = fillDistrokidFields(PLAN);
    expect(missed).toEqual(['genre (Electronic)', 'Apple Music credits (or untick Apple Music and iTunes)']);
  });

  it('opens collapsed Apple credits, replaces the unselected sentinel and verifies the searchable role', () => {
    const select = $('#track-1-performer-1-role');
    select.innerHTML = '<option value="unselected">Select a role</option><option>Other instrument</option>';
    select.insertAdjacentHTML('afterend', '<div><input class="dk-searchable-select__input"></div>');
    const combo = $('.dk-searchable-select__input');
    document.body.insertAdjacentHTML('beforeend', '<div id="requirements-credits"><button class="requirements-item-title"></button></div>');
    const section = $('#requirements-credits');
    const toggle = $('.requirements-item-title');
    toggle.onclick = () => section.classList.toggle('open');
    const plan = { ...PLAN, credits: { ...PLAN.credits, performerRole: null } };
    select.onchange = () => { combo.value = select.value; };
    expect(fillDistrokidFields(plan).missed).toEqual([]);
    expect(section.classList.contains('open')).toBe(true);
    expect(combo.value).toBe('Other instrument');
    select.onchange = null;
    combo.value = '';
    expect(fillDistrokidFields(plan).missed).toContain('Apple Music credits (or untick Apple Music and iTunes)');
    expect(section.classList.contains('open')).toBe(true);
  });

  it('reports incomplete Apple credits if Other instrument is unavailable', () => {
    const { missed } = fillDistrokidFields({ ...PLAN, credits: { ...PLAN.credits, performerRole: null } });
    expect(missed).toEqual(['Apple Music credits (or untick Apple Music and iTunes)']);
  });

  it('checks only the five recognized rows, preserves existing answers and reports other visible requirements', () => {
    const rows = {
      youtube: 'I selected "YouTube Music".', promoservices: 'No promo services that guarantee streams or playlisting',
      recorded: 'I recorded this music, and am authorized to sell it worldwide and collect all royalties.',
      otherartist: "I’m not using any other artist’s name without their approval.",
      tandc: 'I have read and agree to the terms of the DistroKid Distribution Agreement',
      snap: 'Separate store grant',
    };
    document.body.insertAdjacentHTML('beforeend', '<input type="checkbox" id="chkgoogle" checked>' +
      Object.entries(rows).map(([key, label]) => `<div class="label-flex-container"><div><input type="checkbox" class="areyousure" id="areyousure${key}"></div>${label}</div>`).join(''));
    const youtube = $('#areyousureyoutube');
    const snap = $('#areyousuresnap');
    const terms = $('#areyousuretandc');
    const promo = $('#areyousurepromoservices');
    promo.checked = true;
    let clicks = 0;
    promo.onclick = () => { clicks++; };
    snap.hidden = true;
    expect(fillDistrokidChecks()).toEqual([]);
    expect(['youtube', 'promoservices', 'recorded', 'otherartist', 'tandc'].every(key => $('#areyousure' + key).checked)).toBe(true);
    expect(clicks).toBe(0);
    expect(snap.checked).toBe(false);
    terms.checked = false;
    terms.onclick = () => { promo.checked = false; };
    expect(fillDistrokidChecks()).toEqual(['promotion services']);
    terms.onclick = null;
    expect($('[value=distrovid]').checked).toBe(false);
    snap.hidden = false;
    youtube.checked = false;
    $('#chkgoogle').checked = false;
    youtube.hidden = true;
    terms.checked = false;
    terms.closest('.label-flex-container').lastChild.textContent = 'Different agreement';
    $('#areyousurerecorded').remove();
    expect(fillDistrokidChecks()).toEqual(['recording rights', 'distribution agreement', 'additional mandatory checkboxes']);
    expect([terms.checked, snap.checked, youtube.checked]).toEqual([false, false, false]);
  });

  it('discloses AI vocals as all of the audio, and AI music under a human voice as part of it', () => {
    expect(discloseDistrokidAi({ step: 'gate', ai: { lyrics: false, music: true, vocals: true } })).toBe(true);
    expect(checked('ai_gate_')).toBe('1');
    expect(discloseDistrokidAi({ step: 'parts', ai: { lyrics: false, music: true, vocals: true } })).toBe(true);
    const box = (sel) => $(sel).checked;
    expect([box('[name^=ai_lyrics_]'), box('[name^=ai_music_]'), box('[value=full]'), box('[value=partial]')]).toEqual([false, true, true, false]);
    expect(discloseDistrokidAi({ step: 'parts', ai: { lyrics: true, music: true, vocals: false } })).toBe(true);
    expect([box('[name^=ai_lyrics_]'), box('[value=full]'), box('[value=partial]')]).toEqual([true, false, true]);
    expect(checked('ai_partial_audio_type_')).toBe('instruments');
    expect(discloseDistrokidAi({ step: 'gate', ai: { lyrics: false, music: false, vocals: false } })).toBe(true);
    expect(checked('ai_gate_')).toBe('0');
  });

  it("ticks the parts in DistroKid's modal, whose audio boxes have no name, and saves it", () => {
    // The live shape since October 2026: a SweetAlert modal; closing it without Save resets the gate.
    document.body.innerHTML = `
      ${radios('ai_gate_ef56', ['0', '1'])}
      <div class="swal2-popup ai-credits-swal-modal">
        <label><input type="checkbox" class="distroAiLyrics" name="ai_lyrics_ef56" value="1">Lyrics (written by AI)</label>
        <label><input type="checkbox" class="distroAiMusic" name="ai_music_ef56" value="1">Music (composed by AI)</label>
        <label><input type="checkbox" class="distroAiRecordingScope" value="full">All of the audio</label>
        <label><input type="checkbox" class="distroAiRecordingScope" value="partial">Part of the audio</label>
        ${radios('ai_partial_audio_type_ef56', ['vocals', 'instruments'])}
        <button class="swal2-cancel">Cancel</button><button class="swal2-confirm">Save</button>
      </div>`;
    let saved = 0;
    document.querySelector('.swal2-confirm').addEventListener('click', () => { saved += 1; });
    expect(discloseDistrokidAi({ step: 'parts', ai: { lyrics: false, music: true, vocals: true } })).toBe(true);
    const box = (sel) => document.querySelector(sel).checked;
    expect([box('.distroAiLyrics'), box('.distroAiMusic'), box('[value=full]'), box('[value=partial]')]).toEqual([false, true, true, false]);
    expect(saved).toBe(1);
  });

  it('discloses AI music under a human voice in the modal as part of the audio, with instruments', () => {
    document.body.innerHTML = `
      <div class="swal2-popup ai-credits-swal-modal">
        <input type="checkbox" class="distroAiLyrics" name="ai_lyrics_ef56" value="1">
        <input type="checkbox" class="distroAiMusic" name="ai_music_ef56" value="1">
        <input type="checkbox" class="distroAiRecordingScope" value="full">
        <input type="checkbox" class="distroAiRecordingScope" value="partial">
        ${radios('ai_partial_audio_type_ef56', ['vocals', 'instruments'])}
        <button class="swal2-confirm">Save</button>
      </div>`;
    let saved = 0;
    document.querySelector('.swal2-confirm').addEventListener('click', () => { saved += 1; });
    expect(discloseDistrokidAi({ step: 'parts', ai: { lyrics: false, music: true, vocals: false } })).toBe(true);
    const box = (sel) => document.querySelector(sel).checked;
    expect([box('[value=full]'), box('[value=partial]'), box('.distroAiMusic')]).toEqual([false, true, true]);
    expect(checked('ai_partial_audio_type_')).toBe('instruments');
    expect(saved).toBe(1);
  });

  it('fails when a modal is showing but has no Save to press', () => {
    document.body.innerHTML = `
      <div class="swal2-popup">
        <input type="checkbox" name="ai_lyrics_ef56"><input type="checkbox" name="ai_music_ef56">
        <input type="checkbox" class="distroAiRecordingScope" value="full"><input type="checkbox" class="distroAiRecordingScope" value="partial">
      </div>`;
    expect(discloseDistrokidAi({ step: 'parts', ai: { lyrics: false, music: true, vocals: true } })).toBe(false);
  });

  it('confirms the answer stuck: the gate still says yes and the modal closed', () => {
    const ai = { lyrics: false, music: true, vocals: true };
    document.body.innerHTML = `${radios('ai_gate_ef56', ['0', '1'])}`;
    document.querySelector('[value="1"]').checked = true;
    expect(discloseDistrokidAi({ step: 'check', ai })).toBe(true);
    // A Save that didn't take: the gate fell back to No.
    document.querySelector('[value="0"]').checked = true;
    expect(discloseDistrokidAi({ step: 'check', ai })).toBe(false);
    // Or the modal is still open.
    document.querySelector('[value="1"]').checked = true;
    document.body.insertAdjacentHTML('beforeend', '<div class="ai-credits-swal-modal"></div>');
    expect(discloseDistrokidAi({ step: 'check', ai })).toBe(false);
  });

  it('does not save the modal when a part it needed is missing', () => {
    document.body.innerHTML = `<div class="ai-credits-swal-modal"><input type="checkbox" name="ai_music_ef56"><button class="swal2-confirm">Save</button></div>`;
    let saved = 0;
    document.querySelector('.swal2-confirm').addEventListener('click', () => { saved += 1; });
    expect(discloseDistrokidAi({ step: 'parts', ai: { lyrics: false, music: true, vocals: true } })).toBe(false);
    expect(saved).toBe(0);
  });

  it('leaves no paid extra ticked, and names the ones it unticked', () => {
    expect(untickDistrokidExtras()).toEqual({ unticked: ['Social Media Pack', 'Leave a Legacy'], stillTicked: [] });
    expect(document.querySelectorAll('input[name=extras]:checked')).toHaveLength(0);
  });

  it('reports a paid extra whose untick did not take', () => {
    $('input[value=legacy]').addEventListener('click', (e) => e.preventDefault());
    expect(untickDistrokidExtras()).toEqual({ unticked: ['Social Media Pack'], stillTicked: ['Leave a Legacy'] });
  });

  it('starts the preview at minute 0 on the real option, not the blank placeholder', () => {
    fillDistrokidFields({ ...PLAN, previewStart: { min: 0, sec: 42 } });
    const [min, sec] = document.querySelectorAll('.preview select');
    expect([min.selectedIndex, min.value, sec.value]).toEqual([1, '0', '42']);
  });

  it('leaves a store-profile question DistroKid hid for the director', () => {
    document.querySelectorAll('input[name=spotifyArtistID]').forEach((r) => r.closest('label').setAttribute('hidden', ''));
    const { missed } = fillDistrokidFields(PLAN);
    expect(missed).toEqual(['store profiles: new on all five']);
    expect(document.querySelector('input[name=spotifyArtistID]:checked')).toBeNull();
  });
});

describe('DistroKid artist', () => {
  it('types the artist into the field a multi-artist plan shows', () => {
    document.body.innerHTML = '<input id="artistName" name="bandname">';
    expect(setDistrokidArtist('Example Artist')).toEqual({ ok: true, fixed: null });
    expect(document.querySelector('#artistName').value).toBe('Example Artist');
  });

  it('picks the artist from a picker by its shown name', () => {
    document.body.innerHTML = '<select name="bandname"><option value="">Pick</option><option value="a1">Example Artist</option></select>';
    expect(setDistrokidArtist('example artist')).toEqual({ ok: true, fixed: null });
    expect(document.querySelector('select').value).toBe('a1');
  });

  it("accepts a single-artist account's hidden artist when it matches", () => {
    document.body.innerHTML = '<input type="hidden" id="artistName" name="bandname" value="exampleartist">';
    expect(setDistrokidArtist('ExampleArtist')).toEqual({ ok: true, fixed: 'exampleartist' });
  });

  it('matches the hidden artist across case and spacing, and reports the account spelling', () => {
    document.body.innerHTML = '<input type="hidden" id="artistName" name="bandname" value=" exampleartist ">';
    expect(setDistrokidArtist('Example Artist')).toEqual({ ok: true, fixed: 'exampleartist' });
    expect(setDistrokidArtist(' Example  Artist ')).toEqual({ ok: true, fixed: 'exampleartist' });
  });

  it("names the account's own artist when it differs", () => {
    document.body.innerHTML = '<input type="hidden" id="artistName" name="bandname" value="exampleartist">';
    expect(setDistrokidArtist('Someone Else')).toEqual({ ok: false, fixed: 'exampleartist' });
  });

  it('fails when the form has no artist field', () => {
    document.body.innerHTML = '';
    expect(setDistrokidArtist('Example Artist')).toEqual({ ok: false, fixed: null });
  });
});
