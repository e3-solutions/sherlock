const minuteStep = 10;
const bucketsPerHour = 6;
const roles = ['agent', 'subagent', 'unclassified'];
const triggerSelector = '.flame-person, .flame-bucket';

function duration(minutes) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return hours ? `${hours}h ${remainder}m` : `${remainder}m`;
}

function drawHourlyStrip(strip, hours, valueKey, scale, label, units) {
  strip.replaceChildren(...hours.map(hour => {
    const cell = document.createElement('span');
    const bar = document.createElement('i');
    const value = hour[valueKey];
    bar.style.height = `${scale ? (100 * value) / scale : 0}%`;
    cell.title = `${hour.start} UTC · ${units(value)}`;
    cell.append(bar);
    return cell;
  }));
  strip.setAttribute('aria-label', `${label}. ${hours.map(hour =>
    `${hour.start} UTC: ${units(hour[valueKey])}`
  ).join('; ')}`);
}

export function mountActivityHover(root, { people, times, activity, getDailyStats, getRoles }) {
  const personByLabel = new Map(people.map((person, index) => [`Inspect ${person.name}`, index]));
  const sessionsBySlot = people.map(() => new Map());
  for (const record of activity) sessionsBySlot[record.person].set(record.slot, record);
  const hourStarts = times.filter((_, slot) => slot % bucketsPerHour === 0);
  const grid = root.querySelector('.flame-grid');
  const guide = document.createElement('div');
  guide.className = 'activity-guide';
  guide.innerHTML = `
    <div class="activity-guide__hint">
      <span class="activity-guide__arrow" aria-hidden="true">↓</span>
      <div>
        <strong>Try the example</strong>
        <p class="activity-guide__hover-copy">Hover over a teammate or time block to see hourly activity and parallelism.</p>
        <p class="activity-guide__touch-copy">Preview the activity breakdown, or tap a time block to open its evidence.</p>
      </div>
      <button type="button" class="activity-guide__toggle" aria-expanded="false" aria-controls="bonaparte-sample-breakdown">Preview a breakdown</button>
    </div>
    <section class="activity-guide__sample" id="bonaparte-sample-breakdown" aria-label="Example activity breakdown" hidden></section>
  `;
  root.before(guide);
  const sample = guide.querySelector('.activity-guide__sample');
  const sampleButton = guide.querySelector('.activity-guide__toggle');

  const card = document.createElement('aside');
  card.id = 'bonaparte-activity-hover';
  card.className = 'flame-theme activity-hover';
  card.setAttribute('role', 'tooltip');
  card.hidden = true;
  card.innerHTML = `
    <strong class="activity-hover__person" data-field="name"></strong>
    <div class="activity-hover__bucket" data-field="bucket" hidden>
      <div class="activity-hover__topline">
        <span data-field="range"></span>
        <strong data-field="sessions"></strong>
      </div>
      <p data-field="work" hidden></p>
      <dl><dt>Prompts</dt><dd data-field="prompts"></dd></dl>
    </div>
    <div class="activity-hover__body">
      <div>
        <div class="activity-hover__topline activity-hover__headline">
          <div><strong>Observed active hours</strong><p>Last 24 hours</p></div>
          <strong data-field="active"></strong>
        </div>
        <div class="activity-hover__charts">
          <p>Observed activity by hour · UTC</p>
          <div class="activity-hover__strip" role="img" data-field="hourly-active"></div>
          <div class="activity-hover__topline activity-hover__parallelism">
            <p>Parallelism by hour</p>
            <strong data-field="parallelism"></strong>
          </div>
          <div class="activity-hover__strip activity-hover__strip--parallel" role="img" data-field="hourly-parallel"></div>
          <div class="activity-hover__axis" aria-hidden="true" data-field="axis"></div>
        </div>
      </div>
      <div>
        <div class="activity-hover__detail">
          <strong>Active time breakdown</strong>
          <dl>
            <dt>One observed session per bucket</dt><dd data-field="single"></dd>
            <dt>Multiple observed sessions per bucket</dt><dd data-field="multi"></dd>
          </dl>
        </div>
        <div class="activity-hover__detail">
          <strong data-field="session-time"></strong>
          <table aria-label="Observed sessions by role">
            <thead><tr><th scope="col">Role</th><th scope="col" class="activity-hover__bucket-column">Bucket</th><th scope="col">Daily</th></tr></thead>
            <tbody>
              <tr><th scope="row">Agent</th><td class="activity-hover__bucket-column" data-field="bucket-agent"></td><td data-field="daily-agent"></td></tr>
              <tr><th scope="row">Subagent</th><td class="activity-hover__bucket-column" data-field="bucket-subagent"></td><td data-field="daily-subagent"></td></tr>
              <tr><th scope="row">Unclassified</th><td class="activity-hover__bucket-column" data-field="bucket-unclassified"></td><td data-field="daily-unclassified"></td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
    <p class="activity-hover__note">Each active 10-minute bucket counts once for active time and once per session for session time. Parallelism is the average sessions per active bucket. Exact overlap is unknown.</p>
  `;
  document.body.append(card);

  const fields = Object.fromEntries([...card.querySelectorAll('[data-field]')].map(node => [node.dataset.field, node]));
  const bucketColumns = card.querySelectorAll('.activity-hover__bucket-column');
  const [firstHour, midHour] = [hourStarts[0], hourStarts[Math.floor(hourStarts.length / 2)]];
  fields.axis.replaceChildren(...[firstHour, midHour, firstHour].map(label => {
    const tick = document.createElement('span');
    tick.textContent = label;
    return tick;
  }));

  let trigger;
  let renderedPerson;
  let hideTimer;
  let previousDescription;
  let sampleOpen = false;

  function cancelHide() {
    window.clearTimeout(hideTimer);
  }

  function clearTrigger() {
    cancelHide();
    if (trigger) {
      trigger.classList.remove('activity-hover-anchor');
      if (previousDescription === null) trigger.removeAttribute('aria-describedby');
      else trigger.setAttribute('aria-describedby', previousDescription);
    }
    trigger = undefined;
  }

  function hide() {
    clearTrigger();
    card.hidden = true;
    if (sampleOpen) {
      sampleOpen = false;
      sample.hidden = true;
      sampleButton.setAttribute('aria-expanded', 'false');
      sampleButton.textContent = 'Preview a breakdown';
      card.setAttribute('role', 'tooltip');
      document.body.append(card);
    }
  }

  function position() {
    if (!trigger || sampleOpen) return;
    card.style.maxHeight = '';
    const bounds = trigger.getBoundingClientRect();
    const chart = grid.getBoundingClientRect();
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    const gap = 10;
    const maxLeft = document.documentElement.clientWidth - width - gap;
    const maxTop = window.innerHeight - height - gap;

    if (bounds.bottom < 0 || bounds.top > window.innerHeight || bounds.right < chart.left || bounds.left > chart.right) {
      hide();
      return;
    }

    const railEdge = root.querySelector('.flame-rail').getBoundingClientRect().right;
    const preferredLeft = Math.max(gap, Math.min(maxLeft, railEdge + gap));
    let left = preferredLeft;
    let top = Math.max(gap, Math.min(maxTop, bounds.top));
    const coversTrigger = left < bounds.right && left + width > bounds.left
      && top < bounds.bottom && top + height > bounds.top;

    if (coversTrigger) {
      if (bounds.right + gap <= maxLeft) left = bounds.right + gap;
      else if (bounds.left - gap - width >= gap) left = bounds.left - gap - width;
      else if (bounds.bottom + gap <= maxTop) top = bounds.bottom + gap;
      else if (bounds.top - gap - height >= gap) top = bounds.top - gap - height;
      else {
        const spaceAbove = bounds.top - gap * 2;
        const spaceBelow = window.innerHeight - bounds.bottom - gap * 2;
        const placeBelow = spaceBelow >= spaceAbove;
        const available = Math.max(0, placeBelow ? spaceBelow : spaceAbove);
        card.style.maxHeight = `${available}px`;
        top = placeBelow ? bounds.bottom + gap : Math.max(gap, bounds.top - gap - card.offsetHeight);
      }
    }

    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }

  function renderPerson(person) {
    const stats = getDailyStats(person);
    const hours = hourStarts.map(start => ({ start, occupied: 0, sessions: 0 }));
    for (const record of sessionsBySlot[person].values()) {
      if (record.sessions === 0) continue;
      const hour = hours[Math.floor(record.slot / bucketsPerHour)];
      hour.occupied += 1;
      hour.sessions += record.sessions;
    }
    for (const hour of hours) {
      hour.activeMinutes = hour.occupied * minuteStep;
      hour.parallelism = hour.occupied ? hour.sessions / hour.occupied : 0;
    }
    const peak = Math.max(...hours.map(hour => hour.parallelism));
    fields.name.textContent = people[person].name;
    fields.active.textContent = duration(stats.activeMinutes);
    fields.parallelism.textContent = `${stats.averageSessions.toFixed(1)}× avg · ${peak.toFixed(1)}× hourly max`;
    fields.single.textContent = duration(stats.singleMinutes);
    fields.multi.textContent = duration(stats.multiMinutes);
    fields['session-time'].textContent = `≈${duration(stats.estimatedMinutes)} session time`;
    for (const role of roles) fields[`daily-${role}`].textContent = duration(stats.roleMinutes[role]);

    drawHourlyStrip(fields['hourly-active'], hours, 'activeMinutes', 60, 'Observed active minutes by hour',
      value => `${value} min`);
    drawHourlyStrip(fields['hourly-parallel'], hours, 'parallelism', peak, 'Average sessions per active bucket by hour',
      value => value ? `${value.toFixed(1)}×` : 'Inactive');
    renderedPerson = person;
  }

  function show(target) {
    cancelHide();
    if (target === trigger || document.querySelector('.flame-detail[role="dialog"]')) return;
    const bucket = /^bucket-(\d+)-(\d+)$/.exec(target.dataset.testid ?? '');
    const person = bucket ? Number(bucket[1]) : personByLabel.get(target.getAttribute('aria-label'));
    if (!people[person]) return;
    const slot = bucket ? Number(bucket[2]) : null;
    const record = sessionsBySlot[person].get(slot);

    clearTrigger();
    trigger = target;
    previousDescription = trigger.getAttribute('aria-describedby');
    if (!sampleOpen) {
      trigger.setAttribute('aria-describedby', [previousDescription, card.id].filter(Boolean).join(' '));
    }
    trigger.classList.add('activity-hover-anchor');
    if (renderedPerson !== person) renderPerson(person);

    fields.bucket.hidden = slot === null;
    for (const cell of bucketColumns) cell.hidden = slot === null;
    if (slot !== null) {
      const sessionCount = record?.sessions ?? 0;
      fields.range.textContent = `${times[slot]}–${times[slot + 1] ?? times[0]} UTC`;
      fields.sessions.textContent = `${sessionCount} observed ${sessionCount === 1 ? 'session' : 'sessions'}`;
      fields.work.hidden = !record;
      fields.work.textContent = record?.title ?? '';
      fields.prompts.textContent = record?.prompts ?? 0;
      const roleCounts = record ? getRoles(record) : {};
      for (const role of roles) fields[`bucket-${role}`].textContent = roleCounts[role] ?? 0;
    }

    card.hidden = false;
    card.scrollTop = 0;
    position();
  }

  function delayHide() {
    if (sampleOpen) return;
    cancelHide();
    hideTimer = window.setTimeout(hide, 160);
  }

  function onPointerOver(event) {
    if (event.pointerType === 'touch') return;
    const target = event.target.closest(triggerSelector);
    if (target) show(target);
  }

  function onPointerOut(event) {
    if (event.pointerType === 'touch' || !trigger?.contains(event.target)) return;
    if (trigger.contains(event.relatedTarget) || card.contains(event.relatedTarget)) return;
    if (!trigger.matches(':focus-visible')) delayHide();
  }

  function onFocusIn(event) {
    if (event.target.matches(triggerSelector) && event.target.matches(':focus-visible')) show(event.target);
  }

  function onFocusOut(event) {
    if (!sampleOpen && event.target === trigger && !event.relatedTarget?.matches?.(triggerSelector)) hide();
  }

  function toggleSample() {
    if (sampleOpen) {
      hide();
      return;
    }

    const example = grid.querySelector('.has-evidence.selected')
      ?? grid.querySelector('.has-evidence')
      ?? grid.querySelector('.flame-person');
    if (!example) return;

    clearTrigger();
    sampleOpen = true;
    sample.hidden = false;
    sampleButton.setAttribute('aria-expanded', 'true');
    sampleButton.textContent = 'Hide breakdown';
    card.removeAttribute('role');
    card.style.maxHeight = '';
    sample.append(card);
    show(example);
  }

  function onTimelineClick(event) {
    if (!sampleOpen || event.target.closest('.flame-bucket')) hide();
  }

  function onEscape(event) {
    if (event.key === 'Escape') hide();
  }

  function reposition(event) {
    if (event.target !== card) position();
  }

  const listeners = new AbortController();
  const { signal } = listeners;
  sampleButton.dataset.cta = 'view_breakdown';
  document.addEventListener('click', event => {
    const action = event.target.closest('[data-cta]')?.dataset.cta;
    if (!action) return;
    if (action === 'view_breakdown' && sampleOpen) return;
    const payload = new Blob([JSON.stringify({ action })], { type: 'application/json' });
    navigator.sendBeacon('/landing/interactions', payload);
  }, { capture: true, signal });
  root.addEventListener('pointerover', onPointerOver, { signal });
  root.addEventListener('pointerout', onPointerOut, { signal });
  root.addEventListener('focusin', onFocusIn, { signal });
  root.addEventListener('focusout', onFocusOut, { signal });
  root.addEventListener('click', onTimelineClick, { signal });
  sampleButton.addEventListener('click', toggleSample, { signal });
  card.addEventListener('pointerenter', cancelHide, { signal });
  card.addEventListener('pointerleave', delayHide, { signal });
  document.addEventListener('keydown', onEscape, { signal });
  window.addEventListener('scroll', reposition, { capture: true, passive: true, signal });
  window.addEventListener('resize', reposition, { passive: true, signal });

  return () => {
    listeners.abort();
    hide();
    card.remove();
    guide.remove();
  };
}
