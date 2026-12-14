const statusColorMap = {
    'To Do': '#6ec5ff',
    'In Review': '#f5d469',
    'In Progress': '#4b8cff',
    'Done': '#1fce88'
};
const statusOrder = ['To Do', 'In Progress', 'In Review', 'Done'];
const completedStatusKeys = new Set(['done', 'ready for deployment']);
const completedStoryPointLabel = 'Done + Ready for Deployment';
const storyPointSizeMap = new Map([
    [1, 'XS'],
    [2, 'S'],
    [3, 'M'],
    [5, 'L'],
    [8, 'XL']
]);
const storyPointSizeOrder = ['XS', 'S', 'M', 'L', 'XL'];
const storyPointSizeColorMap = {
    XS: '#9fd7ff',
    S: '#5fa8ff',
    M: '#f5d469',
    L: '#f0a74f',
    XL: '#e65b5b'
};
const defaultCsvVisibleColumns = new Set([
    'issue key',
    'summary',
    'status',
    'custom field (story point estimate)',
    'created',
    'updated',
    'labels'
]);
let sprintTrendChart = null;
let sprintMemberChart = null;
let sprintSummaryChart = null;
let memberSummaryChart = null;
let sprint3SummaryChart = null;
let storyPointStackedChart = null;
let storyPointBubbleChart = null;
let showPreviousSprintBubbles = true;
const PREVIOUS_SPRINTS_IN_BUBBLE_CHART = 3;
const memberPalette = ['#c9a85c', '#4b8cff', '#6ec5ff', '#f5d469', '#ff5f56', '#7de1c3'];
let statusChartInstance = null;
let teamCache = [];
const memberStatusCharts = new Map();
const excludedAverageNames = [];
const excludedByDefaultNames = [];
const isActiveMember = (member = {}) => member?.active !== false;
const getActiveMembers = (members = []) => (members || []).filter(isActiveMember);
let selectedMemberNames = new Set();
let isMemberFilterInitialized = false;
const normalizeStatusKey = (status = '') => String(status || '').trim().replace(/\s+/g, ' ').toLowerCase();
// Jira renamed some workflow statuses (e.g. "Done" -> "Done / Close", "In Review" -> "IN REVIEW / QA").
// Map them back to the canonical names the charts use.
const statusAliasMap = new Map([
    ['done / close', 'Done'],
    ['done/close', 'Done'],
    ['closed', 'Done'],
    ['in review / qa', 'In Review'],
    ['in review/qa', 'In Review']
]);
const canonicalizeStatus = (status = '') => {
    const raw = String(status || '').trim();
    return statusAliasMap.get(normalizeStatusKey(raw)) || raw;
};
const isCompletedStatus = (status = '') => completedStatusKeys.has(normalizeStatusKey(status));
let labelMapByAssigneeCurrent = new Map();
let labelMapByAssigneeTotal = new Map();
let isCurrentLabelsReady = false;
let isTotalLabelsReady = false;
let memberVelocityRequestId = 0;
let sprintOverviewRequestId = 0;
const csvTableState = {
    header: [],
    rows: [],
    assigneeIndex: -1,
    assigneeAliases: new Map(),
    statusIndex: -1,
    visibleColumns: new Set()
};
let explicitAssigneeAliases = new Map();

function getSelectedTeamMembers(teamMembers = teamCache) {
    const activeMembers = getActiveMembers(teamMembers);
    if (!isMemberFilterInitialized) return activeMembers;
    return activeMembers.filter(member => selectedMemberNames.has(member?.name));
}

function getSelectedMemberNameSet(teamMembers = teamCache) {
    return new Set(getSelectedTeamMembers(teamMembers).map(member => member?.name).filter(Boolean));
}

function getFilteredSprintMembers(members = [], selectedNames = getSelectedMemberNameSet()) {
    const activeMembers = getActiveMembers(members);
    if (!selectedNames || !selectedNames.size) return [];
    return activeMembers.filter(member => selectedNames.has(member?.name));
}

function hasNoSelectedMembers(teamMembers = []) {
    return isMemberFilterInitialized && !getActiveMembers(teamMembers).length;
}

function buildMemberFilter(teamMembers = [], onChange = () => {}) {
    const optionsEl = document.querySelector('[data-member-filter-options]');
    const allButton = document.querySelector('[data-member-filter-all]');
    const clearButton = document.querySelector('[data-member-filter-clear]');
    if (!optionsEl) return;

    const activeMembers = getActiveMembers(teamMembers);
    if (!isMemberFilterInitialized) {
        selectedMemberNames = new Set(activeMembers
            .map(member => member?.name)
            .filter(name => name && !excludedByDefaultNames.includes(name)));
        isMemberFilterInitialized = true;
    }

    optionsEl.innerHTML = activeMembers.map(member => {
        const name = member?.name || '';
        const checked = selectedMemberNames.has(name) ? ' checked' : '';
        return `
            <label class="member-filter__option">
                <input type="checkbox" value="${escHtml(name)}"${checked}>
                <span>${escHtml(name)}</span>
            </label>
        `;
    }).join('');

    const syncSelection = () => {
        selectedMemberNames = new Set(
            Array.from(optionsEl.querySelectorAll('input[type="checkbox"]:checked'))
                .map(input => input.value)
                .filter(Boolean)
        );
        onChange();
    };

    optionsEl.addEventListener('change', syncSelection);
    if (allButton && !allButton.dataset.bound) {
        allButton.addEventListener('click', () => {
            optionsEl.querySelectorAll('input[type="checkbox"]').forEach(input => {
                input.checked = true;
            });
            syncSelection();
        });
        allButton.dataset.bound = 'true';
    }
    if (clearButton && !clearButton.dataset.bound) {
        clearButton.addEventListener('click', () => {
            optionsEl.querySelectorAll('input[type="checkbox"]').forEach(input => {
                input.checked = false;
            });
            syncSelection();
        });
        clearButton.dataset.bound = 'true';
    }
}

const trendDeltaLabelPlugin = {
    id: 'trendDeltaLabelPlugin',
    afterDatasetsDraw(chart) {
        const { ctx } = chart;
        const pluginOptions = chart.options?.plugins?.trendDeltaLabelPlugin || {};
        const showLastPointValue = pluginOptions.showLastPointValue === true;
        const showLastPointTotal = pluginOptions.showLastPointTotal === true;
        ctx.save();
        ctx.font = 'bold 11px Roboto Condensed';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';

        chart.data.datasets.forEach((dataset, datasetIndex) => {
            if (dataset?.hideTrendDeltaLabel) return;
            const meta = chart.getDatasetMeta(datasetIndex);
            if (meta?.hidden) return;
            const data = dataset.data || [];
            meta.data.forEach((point, idx) => {
                if (!point || data[idx] == null) return;
                const current = Number(data[idx]) || 0;
                const prev = idx > 0 ? Number(data[idx - 1]) || 0 : null;
                const isLastPoint = idx === data.length - 1;
                let label;
                if (isLastPoint && (showLastPointValue || showLastPointTotal)) {
                    const lastValue = showLastPointTotal
                        ? Number(dataset.totals?.[idx])
                        : current;
                    label = Number.isFinite(lastValue) ? `${lastValue}` : `${current}`;
                } else {
                    label = '—';
                    if (prev !== null) {
                        const diff = current - prev;
                        if (diff > 0) label = `+${diff}`;
                        else if (diff < 0) label = `${diff}`;
                        else label = '=';
                    }
                }
                ctx.fillStyle = dataset.borderColor || '#d7d7d7';
                ctx.fillText(label, point.x, point.y - 10);
            });
        });

        ctx.restore();
    }
};

function getNonZeroAverage(values = []) {
    const numeric = values.map(v => Number(v) || 0).filter(v => v > 0);
    if (!numeric.length) return 0;
    const sum = numeric.reduce((acc, n) => acc + n, 0);
    return sum / numeric.length;
}

function getCompletedStoryPointsFromEntry(entry = {}) {
    return Object.keys(entry || {}).reduce((sum, key) => {
        if (key === 'date' || !isCompletedStatus(key)) return sum;
        const val = Number(entry[key]) || 0;
        return sum + val;
    }, 0);
}

function getSprintAveragesForIndex(chart, index) {
    if (!chart || index == null) return { doneAvg: null, totalAvg: null };
    const doneValues = [];
    const totalValues = [];

    (chart.data?.datasets || []).forEach(ds => {
        if (ds.excludeFromAverage) return;
        const done = Number(ds.data?.[index]) || 0;
        const total = Number(ds.totals?.[index]) || 0;
        if (done > 0) doneValues.push(done);
        if (total > 0) totalValues.push(total);
    });

    const doneAvg = doneValues.length ? getNonZeroAverage(doneValues) : null;
    const totalAvg = totalValues.length ? getNonZeroAverage(totalValues) : null;
    return { doneAvg, totalAvg };
}

// Status overview donut chart
const statusCtx = document.getElementById('statusChart');
if (statusCtx) {
    statusChartInstance = new Chart(statusCtx, {
        type: 'doughnut',
        data: {
            labels: statusOrder,
            datasets: [{
                data: [35, 5, 6, 16],
                backgroundColor: [
                    statusColorMap['To Do'],
                    statusColorMap['In Progress'],
                    statusColorMap['In Review'],
                    statusColorMap['Done']
                ],
                borderWidth: 0,
                hoverOffset: 6,
                cutout: '62%'
            }]
        },
        options: {
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff'
                }
            }
        }
    });
}

const radarBaseConfig = {
    type: 'radar',
    options: {
        responsive: true,
        maintainAspectRatio: true,
        scales: {
            r: {
                beginAtZero: true,
                max: 10,
                ticks: {
                    stepSize: 2,
                    font: {
                        size: 10,
                        family: 'Roboto Condensed',
                        weight: 'bold'
                    },
                    color: '#666',
                    backdropColor: 'transparent'
                },
                pointLabels: {
                    font: {
                        size: 11,
                        weight: 'bold',
                        family: 'Roboto Condensed'
                    },
                    color: '#c9a85c'
                },
                grid: {
                    color: 'rgba(255, 255, 255, 0.1)',
                    circular: true
                },
                angleLines: {
                    color: 'rgba(255, 255, 255, 0.1)'
                }
            }
        },
        plugins: {
            legend: { display: false },
            tooltip: {
                enabled: true,
                backgroundColor: 'rgba(26, 26, 26, 0.95)',
                titleColor: '#c9a85c',
                bodyColor: '#ffffff',
                borderColor: '#c9a85c',
                borderWidth: 1,
                padding: 12,
                displayColors: false,
                titleFont: {
                    family: 'Bebas Neue',
                    size: 14,
                    weight: 'normal'
                },
                bodyFont: {
                    family: 'Roboto Condensed',
                    size: 13,
                    weight: 'bold'
                },
                callbacks: {
                    label: function(context) {
                        const label = context.dataset?.label || 'Level';
                        return `${label}: ${context.parsed.r}/10`;
                    }
                }
            }
        },
        onHover: (event, activeElements) => {
            event.native.target.style.cursor = activeElements.length > 0 ? 'pointer' : 'default';
        }
    }
};

function createRadarChart(canvas, labels, currentLevels, initialLevels) {
    const datasets = [{
        label: 'Current',
        data: currentLevels,
        backgroundColor: 'rgba(201, 168, 92, 0.15)',
        borderColor: '#c9a85c',
        borderWidth: 2.5,
        pointBackgroundColor: '#c9a85c',
        pointBorderColor: '#1a1a1a',
        pointBorderWidth: 2,
        pointRadius: 5,
        pointHoverBackgroundColor: '#ffffff',
        pointHoverBorderColor: '#c9a85c',
        pointHoverRadius: 7,
        fill: true
    }];

    if (Array.isArray(initialLevels) && initialLevels.length === labels.length) {
        datasets.push({
            label: 'Initial',
            data: initialLevels,
            backgroundColor: 'rgba(201, 168, 92, 0.04)',
            borderColor: 'rgba(201, 168, 92, 0.55)',
            borderWidth: 1.6,
            borderDash: [6, 6],
            pointBackgroundColor: 'rgba(201, 168, 92, 0.6)',
            pointBorderColor: '#0f0f0f',
            pointBorderWidth: 2,
            pointRadius: 4,
            pointHoverRadius: 6,
            fill: false
        });
    }

    return new Chart(canvas, {
        ...radarBaseConfig,
        data: {
            labels,
            datasets
        }
    });
}

function createMiniDonut(canvasId, labels, counts) {
    const ctx = document.getElementById(canvasId);
    if (!ctx) return null;

    const total = counts.reduce((sum, n) => sum + n, 0);
    const totalEl = document.querySelector(`[data-total-for="${canvasId}"]`);
    if (totalEl) totalEl.textContent = total;

    const colors = labels.map(label => statusColorMap[label] || '#6ec5ff');

    return new Chart(ctx, {
        type: 'doughnut',
        data: {
            labels,
            datasets: [{
                data: counts,
                backgroundColor: colors,
                borderWidth: 0,
                hoverOffset: 4,
                cutout: '60%'
            }]
        },
        options: {
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff'
                }
            }
        }
    });
}

function setupSkillInteractions(card, chart) {
    const tags = card.querySelectorAll('.skills-legend .skill-tag');
    const radarCanvas = card.querySelector('.chart-container canvas');
    const basePointStyles = chart.data.datasets.map(ds => ({
        radius: ds.pointRadius || 5,
        bg: ds.pointBackgroundColor || '#c9a85c',
        border: ds.pointBorderColor || '#1a1a1a',
        borderWidth: ds.pointBorderWidth || 2
    }));

    const setPointState = (skillIndex = null) => {
        chart.data.datasets.forEach((_, datasetIndex) => {
            const meta = chart.getDatasetMeta(datasetIndex);
            const base = basePointStyles[datasetIndex] || {};

            meta.data.forEach((point, index) => {
                const isActive = skillIndex === index;
                point.options.pointRadius = isActive ? (base.radius + 3) : base.radius;
                point.options.pointBackgroundColor = isActive ? '#ffffff' : base.bg;
                point.options.pointBorderColor = isActive ? '#c9a85c' : base.border;
                point.options.pointBorderWidth = isActive ? 3 : base.borderWidth;
            });
        });
        chart.update('none');
    };

    const highlight = (skillIndex) => {
        setPointState(skillIndex);
    };

    const resetHighlight = () => {
        setPointState(null);
        chart.setActiveElements([]);
        chart.tooltip.setActiveElements([], { x: 0, y: 0 });
        chart.update('none');
    };

    const activateTooltip = (index) => {
        const activeElements = chart.data.datasets.map((_, datasetIndex) => ({
            datasetIndex,
            index
        }));
        chart.setActiveElements(activeElements);
        chart.tooltip.setActiveElements(activeElements, { x: 0, y: 0 });
        chart.update('none');
    };

    tags.forEach((tag, tagIndex) => {
        tag.addEventListener('click', () => {
            const wasActive = tag.classList.contains('active');
            tags.forEach(t => t.classList.remove('active'));

            if (!wasActive) {
                tag.classList.add('active');
                highlight(tagIndex);
                activateTooltip(tagIndex);
            } else {
                resetHighlight();
            }
        });

        tag.addEventListener('mouseenter', () => {
            if (!tag.classList.contains('active')) {
                highlight(tagIndex);
            }
        });

        tag.addEventListener('mouseleave', () => {
            if (!tag.classList.contains('active')) {
                resetHighlight();
            }
        });
    });

    if (radarCanvas) {
        radarCanvas.addEventListener('click', (e) => {
            const points = chart.getElementsAtEventForMode(e, 'nearest', { intersect: true }, true);
            if (points.length > 0) {
                const pointIndex = points[0].index;
                const wasActive = tags[pointIndex].classList.contains('active');

                tags.forEach(t => t.classList.remove('active'));

                if (!wasActive) {
                    tags[pointIndex].classList.add('active');
                    highlight(pointIndex);
                    activateTooltip(pointIndex);
                } else {
                    resetHighlight();
                }
            }
        });
    }
}

function setupCardToggle(card) {
    const toggle = card.querySelector('.card-toggle');
    const details = card.querySelector('.dev-details');
    const label = card.querySelector('.toggle-label');
    if (!toggle || !details || !label) return;

    const setState = (expanded) => {
        card.classList.toggle('collapsed', !expanded);
        details.hidden = !expanded;
        toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        label.textContent = expanded ? 'Hide details' : 'More details';
    };

    setState(false);
    toggle.addEventListener('click', () => {
        const isExpanded = toggle.getAttribute('aria-expanded') === 'true';
        setState(!isExpanded);
    });
}

function buildStatusRows(labels, counts, memberName = '') {
    return labels.map((label, idx) => {
        const color = statusColorMap[label] || '#6ec5ff';
        const count = counts[idx] ?? 0;
        const dataAttr = memberName ? `data-member-status="${memberName}" data-status-key="${label}"` : '';
        return `
            <div class="mini-status-row">
                <span class="mini-status-dot" style="background:${color}"></span>
                <span class="mini-status-label">${label}</span>
                <span class="mini-status-value" ${dataAttr}>${count}</span>
            </div>
        `;
    }).join('');
}

function buildSkillTags(labels) {
    return labels.map(label => `<span class="skill-tag">${label}</span>`).join('');
}

function buildWordCloudTagsFromCounts(countsMap) {
    if (!countsMap || (countsMap instanceof Map && countsMap.size === 0)) {
        return '<span class="word-cloud-placeholder">Sin labels</span>';
    }

    const entries = countsMap instanceof Map
        ? Array.from(countsMap.entries())
        : Object.entries(countsMap || {});

    if (!entries.length) return '<span class="word-cloud-placeholder">Sin labels</span>';

    entries.sort((a, b) => b[1] - a[1]);
    const maxCount = entries[0]?.[1] || 1;

    return entries.map(([label, count]) => {
        const ratio = maxCount ? count / maxCount : 0;
        let size = 'sm';
        if (ratio >= 0.75) size = 'xl';
        else if (ratio >= 0.5) size = 'lg';
        else if (ratio >= 0.25) size = 'md';
        return `<span class="word-cloud-tag word-cloud-tag--${size}">${label}</span>`;
    }).join('');
}

function getWordCloudMarkupForMember(name = '', mode = 'current') {
    const isTotal = mode === 'total';
    const map = isTotal ? labelMapByAssigneeTotal : labelMapByAssigneeCurrent;
    const isReady = isTotal ? isTotalLabelsReady : isCurrentLabelsReady;
    if (!isReady || !map || map.size === 0) {
        return '<span class="word-cloud-placeholder">Loading labels...</span>';
    }
    return buildWordCloudTagsFromCounts(map.get(name));
}

function normalizeSkillData(skills = {}) {
    const labels = skills.labels || [];
    const currentLevels = skills.levels || skills.current || [];
    let initialLevels = skills.initialLevels || skills.initial || [];

    if (!Array.isArray(initialLevels) || initialLevels.length !== labels.length) {
        initialLevels = labels.map((_, idx) => {
            const current = Number(currentLevels[idx]) || 0;
            return Math.max(1, current - 2);
        });
    }

    return { labels, currentLevels, initialLevels };
}

const badgeAssets = {
    js: 'images/badges/js.svg',
    dotnet: 'images/badges/dotnet.svg',
    net: 'images/badges/dotnet.svg',
    fire: 'images/badges/fire.svg',
    diamond: 'images/badges/diamond.svg',
    aws: 'images/badges/aws.svg',
    laravel: 'images/badges/laravel.svg',
    swift: 'images/badges/swift.svg',
    android: 'images/badges/android.svg',
    e2e: 'images/badges/e2e.svg',
    cypress: 'images/badges/cypress.svg',
    jira: 'images/badges/jira.svg',
    confluence: 'images/badges/confluence.svg',
    dotnet: 'images/badges/dotnet.svg',
    claude: 'images/badges/claude.svg',
    browserstack: 'images/badges/browserstack.svg',
    // Achievement badges (based on Jira sprint exports)
    workhorse: 'images/badges/workhorse.svg',
    'quality-guardian': 'images/badges/quality-guardian.svg',
    'epic-builder': 'images/badges/epic-builder.svg',
    veteran: 'images/badges/veteran.svg',
    'swiss-army-knife': 'images/badges/swiss-army-knife.svg',
    consistent: 'images/badges/consistent.svg',
    'bug-slayer': 'images/badges/bug-slayer.svg',
    'rising-star': 'images/badges/rising-star.svg',
    'mobile-specialist': 'images/badges/mobile-specialist.svg',
    firefighter: 'images/badges/firefighter.svg',
    'fast-starter': 'images/badges/fast-starter.svg',
    'sprint-master': 'images/badges/sprint-master.svg',
    'founding-member': 'images/badges/founding-member.svg'
};

// Tooltip text for every badge: what it means and, for achievements, how it is earned.
// Achievement criteria come from the Jira sprint exports (issue counts, priority, consistency).
const badgeInfo = {
    // Tech / tools
    js: { name: 'JavaScript', text: 'Works with JavaScript and modern web development.' },
    dotnet: { name: '.NET', text: 'Backend development with the .NET platform.' },
    net: { name: '.NET', text: 'Backend development with the .NET platform.' },
    aws: { name: 'AWS', text: 'Cloud infrastructure and deployments on Amazon Web Services.' },
    laravel: { name: 'Laravel', text: 'PHP backend development with the Laravel framework.' },
    swift: { name: 'Swift', text: 'Native iOS development with Swift.' },
    android: { name: 'Android', text: 'Native Android app development.' },
    e2e: { name: 'End-to-End Testing', text: 'Writes and runs end-to-end tests that cover full user flows.' },
    cypress: { name: 'Cypress', text: 'Automated browser testing with Cypress.' },
    jira: { name: 'Jira', text: 'Plans, tracks and closes work in Jira sprints.' },
    confluence: { name: 'Confluence', text: 'Documents decisions, standards and retrospectives in Confluence.' },
    claude: { name: 'Claude', text: 'Uses Claude as an AI assistant in day-to-day work.' },
    browserstack: { name: 'BrowserStack', text: 'Tests across real browsers and devices with BrowserStack.' },
    fire: { name: 'On Fire', text: 'Sustained high output over recent sprints.' },
    diamond: { name: 'Diamond', text: 'Top-tier contributor recognized by the team.' },
    // Achievements
    workhorse: { name: 'Workhorse', text: 'Closes the most issues on the team across all sprints.' },
    'quality-guardian': { name: 'Quality Guardian', text: 'Protects quality by closing a high number of bugs and high-priority issues.' },
    'epic-builder': { name: 'Epic Builder', text: 'Delivers the big features: closes the most Stories (large, multi-step work).' },
    veteran: { name: 'Veteran', text: 'Active in 20+ sprints, from the early days of the project.' },
    'swiss-army-knife': { name: 'Swiss Army Knife', text: 'Versatile: work is spread evenly across mobile, fixes, infra, docs and QA.' },
    consistent: { name: 'Mr. Consistent', text: 'Closes about 98% of assigned issues, with very few left open or carried over.' },
    'bug-slayer': { name: 'Bug Slayer', text: 'Resolves the most bugs: almost every bug assigned gets closed.' },
    'rising-star': { name: 'Rising Star', text: 'Most issues closed in the last 4 sprints: fast growth and strong recent output.' },
    'mobile-specialist': { name: 'Mobile Specialist', text: 'Most of the work is focused on mobile app features and fixes.' },
    firefighter: { name: 'Firefighter', text: 'Takes the urgent work: closes the most High/Highest priority issues on the team.' },
    'fast-starter': { name: 'Fast Starter', text: 'Joined recently and already delivers at the pace of veterans.' },
    'sprint-master': { name: 'Sprint Master', text: 'Keeps the sprints moving: Stories, requirements and docs across 19+ sprints.' },
    'founding-member': { name: 'Founding Member', text: 'Part of the original team and closed 100% of assigned issues.' }
};

const escapeAttr = value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function buildBadges(badges = []) {
    const list = badges.length ? badges : ['js'];
    const columnsClass = list.length > 4 ? 'dev-badges dev-badges--two' : 'dev-badges';
    const items = list.map(key => {
        const normalized = (key || '').toString().toLowerCase();
        const src = badgeAssets[normalized];
        const info = badgeInfo[normalized];
        const name = info ? info.name : String(key);
        const text = info ? info.text : 'Badge';
        const label = `${name}: ${text}`;
        const attrs = `data-badge-name="${escapeAttr(name)}" data-badge-text="${escapeAttr(text)}" aria-label="${escapeAttr(label)}" tabindex="0"`;
        if (src) {
            return `<span class="dev-badge" ${attrs}><img src="${src}" alt="" aria-hidden="true"></span>`;
        }
        return `<span class="dev-badge dev-badge--text" ${attrs}>${key}</span>`;
    }).join('');
    return `<div class="${columnsClass}">${items}</div>`;
}

function getAvatarPaths(member = {}) {
    const hero = (member.hero || '').toString().toLowerCase();
    const level = Number(member.level) || 10;
    const folder = hero ? `images/avatar/${hero}` : (member.avatarFolder || '');
    const main = folder ? `${folder}/${level}.png` : (member.avatar || '');
    const circle = folder ? `${folder}/circle.png` : (member.avatar ? member.avatar.replace(/[^/]+$/, 'circle.png') : '');
    return { folder, main, circle };
}

function renderWorkload(team = [], taskOverride = {}) {
    const container = document.getElementById('workload-list');
    if (!container) return;

    const normalized = (team || []).map(member => {
        const paths = getAvatarPaths(member);
        const overrideTasks = taskOverride[member.name];
        const counts = (member.status?.counts || []).map(n => Number(n) || 0);
        const defaultTasks = counts.reduce((sum, n) => sum + n, 0);
        const tasks = typeof overrideTasks === 'number' ? overrideTasks : defaultTasks;
        const color = member.color || '#c9a85c';
        return {
            name: member.name || 'Unassigned',
            role: member.role || '',
            avatarMain: paths.main,
            avatarCircle: paths.circle,
            color,
            tasks
        };
    });

    const totalTasks = normalized.reduce((sum, member) => sum + member.tasks, 0);
    const safeTotal = totalTasks > 0 ? totalTasks : 1;
    normalized.sort((a, b) => (b.tasks || 0) - (a.tasks || 0));

    const rows = normalized.map(member => {
        const percent = member.tasks ? Math.round((member.tasks / safeTotal) * 100) : 0;
        const percentLabel = member.tasks ? `${percent}%` : '...';
        const initial = (member.name || '?').charAt(0).toUpperCase();
        const avatarSrc = member.avatarCircle || member.avatarMain;
        const avatar = avatarSrc
            ? `<div class="workload-avatar" style="--avatar-border:${member.color};"><img src="${avatarSrc}" alt="${member.name}"></div>`
            : `<div class="workload-avatar workload-avatar--fallback" style="--avatar-border:${member.color};">${initial}</div>`;

        return `
            <div class="workload-row">
                <div class="workload-person">
                    ${avatar}
                    <div>
                        <div class="workload-name">${member.name}</div>
                        <div class="workload-role">${member.role || 'Contributor'}</div>
                    </div>
                </div>
                <div class="workload-progress">
                    <span class="workload-percent">${percentLabel}</span>
                    <div class="workload-bar">
                        <span class="workload-bar-fill" style="width:${percent}%;"></span>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = rows || '<p class="workload-desc">No workload data available.</p>';
}

async function loadTeam() {
    const teamGrid = document.getElementById('team-grid');

    const fallbackData = {
        team: [
            {
                name: 'Samil Vargas',
                role: 'Senior Full Stack Developer',
                hero: 'dexter',
                level: 10,
                color: '#c9a85c',
                badges: ['fire', 'js'],
                skills: {
                    labels: ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Flutter'],
                    levels: [9, 9, 9, 8, 7],
                    initialLevels: [7, 7, 8, 6, 5]
                },
                status: {
                    labels: ['To Do', 'In Progress', 'In Review', 'Done'],
                    counts: [8, 3, 2, 7]
                }
            },
            {
                name: 'Roberto Hiraldo',
                role: 'Senior Full Stack Developer',
                hero: 'darkowl',
                level: 10,
                color: '#4b8cff',
                badges: ['fire', 'js', 'android'],
                skills: {
                    labels: ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Flutter'],
                    levels: [8, 7, 8, 7, 8],
                    initialLevels: [6, 6, 6, 5, 6]
                },
                status: {
                    labels: ['To Do', 'In Progress', 'In Review', 'Done'],
                    counts: [6, 4, 1, 4]
                }
            },
            {
                name: 'Nicolás Díaz',
                role: 'Mid Full Stack Developer',
                hero: 'deadpool',
                level: 10,
                color: '#6ec5ff',
                badges: ['diamond', 'js', 'claude'],
                skills: {
                    labels: ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Flutter'],
                    levels: [7, 6, 7, 6, 5],
                    initialLevels: [5, 5, 5, 4, 4]
                },
                status: {
                    labels: ['To Do', 'In Progress', 'In Review', 'Done'],
                    counts: [5, 2, 1, 4]
                }
            },
            {
                name: 'Guillermo Malagón',
                role: 'Project manager',
                hero: 'hulk',
                level: 10,
                color: '#f5d469',
                badges: ['diamond', 'js'],
                skills: {
                    labels: ['JavaScript', 'TypeScript', 'React', 'Node.js', 'Flutter'],
                    levels: [7, 6, 7, 6, 5],
                    initialLevels: [5, 5, 5, 4, 4]
                },
                status: {
                    labels: ['To Do', 'In Progress', 'In Review', 'Done'],
                    counts: [5, 2, 1, 4]
                }
            }
        ]
    };

    const renderTeam = (team = []) => {
        if (!teamGrid) return;
        teamGrid.innerHTML = '';

        team.forEach((member, index) => {
            const radarId = `chart-${index}`;
            const donutId = `devStatus-${index}`;
            const avatarPaths = getAvatarPaths(member);
            const skillData = normalizeSkillData(member.skills);
            const wordCloudMarkup = getWordCloudMarkupForMember(member.name);

            const card = document.createElement('div');
            card.className = 'developer-card';
            card.setAttribute('data-member-card', member.name || '');
            card.innerHTML = `
                <div class="dev-header">
                    <div class="dev-media">
                        ${buildBadges(member.badges)}
                        <div class="dev-image">
                            <img src="${avatarPaths.main}" alt="Avatar of ${member.name}">
                        </div>
                    </div>
                    <h2 class="dev-name">${member.name}</h2>
                    <span class="dev-level">${member.role}</span>
                </div>
                <button class="card-toggle" type="button" aria-expanded="false">
                    <span class="toggle-label">More details</span>
                    <span class="toggle-icon">▼</span>
                </button>
                <div class="dev-details">
                    <div class="word-cloud">
                        <div class="word-cloud-header">
                            <h4 class="word-cloud-title">Word Cloud</h4>
                            <button class="word-cloud-toggle" type="button" data-wordcloud-toggle>
                                View cumulative
                            </button>
                        </div>
                        <div class="word-cloud-body">
                            ${wordCloudMarkup}
                        </div>
                    </div>
                    <div class="mini-metrics-card">
                        <h4 class="mini-status-title">Velocity</h4>
                        <div class="mini-metric-row">
                            <span class="mini-metric-label" data-member-velocity-label>Sprint Vel.</span>
                            <span class="mini-metric-value" data-member-velocity="${member.name}">0</span>
                        </div>
                        <div class="mini-metric-row">
                            <span class="mini-metric-label">Highest Sprint Vel.</span>
                            <span class="mini-metric-value" data-member-highest-velocity="${member.name}">0</span>
                        </div>
                        <div class="mini-metric-row">
                            <span class="mini-metric-label">Average Sprint Vel.</span>
                            <span class="mini-metric-value" data-member-average-velocity="${member.name}">0</span>
                        </div>
                    </div>
                    <div class="mini-status-card is-hidden-for-later">
                        <h4 class="mini-status-title">Work Status</h4>
                        <div class="mini-donut">
                            <div class="mini-donut-wrap">
                                <canvas id="${donutId}"></canvas>
                                <div class="mini-donut-center">
                                    <div class="mini-donut-total" data-total-for="${donutId}"></div>
                                    <div class="mini-donut-sub">tasks</div>
                                </div>
                            </div>
                        </div>
                        <div class="mini-status-legend">
                            ${buildStatusRows(member.status.labels, member.status.counts, member.name)}
                        </div>
                    </div>
                    <div class="chart-container is-hidden-for-later">
                        <canvas id="${radarId}"></canvas>
                    </div>
                    <div class="radar-legend is-hidden-for-later">
                        <span class="radar-pill radar-pill--current">Current</span>
                        <span class="radar-pill radar-pill--initial">Initial</span>
                    </div>
                    <div class="skills-legend is-hidden-for-later">
                        ${buildSkillTags(skillData.labels)}
                    </div>
                </div>
            `;

            teamGrid.appendChild(card);
            card.dataset.wordcloudMode = 'current';

            const wordCloudToggle = card.querySelector('[data-wordcloud-toggle]');
            if (wordCloudToggle) {
                wordCloudToggle.addEventListener('click', () => {
                    const currentMode = card.dataset.wordcloudMode || 'current';
                    const nextMode = currentMode === 'current' ? 'total' : 'current';
                    card.dataset.wordcloudMode = nextMode;
                    wordCloudToggle.textContent = nextMode === 'current'
                        ? 'View cumulative'
                        : 'View sprint';
                    updateWordClouds();
                });
            }

            const radarChart = createRadarChart(
                card.querySelector(`#${radarId}`),
                skillData.labels,
                skillData.currentLevels,
                skillData.initialLevels
            );

            const donutChart = createMiniDonut(donutId, member.status.labels, member.status.counts);
            setupSkillInteractions(card, radarChart);
            setupCardToggle(card);

            const totalEl = card.querySelector(`[data-total-for="${donutId}"]`);
            const statusNodes = card.querySelectorAll(`[data-member-status="${member.name}"]`);
            memberStatusCharts.set(member.name, { chart: donutChart, totalEl, statusNodes });
        });
    };

    try {
        const response = await fetch('./data/team.json');
        const data = await response.json();
        const team = data.team || [];
        const finalTeam = team.length ? team : fallbackData.team;
        explicitAssigneeAliases = buildExplicitAliasMapFromTeam(finalTeam);
        const activeTeam = getActiveMembers(finalTeam);
        renderTeam(activeTeam);
        renderWorkload(activeTeam);
        teamCache = activeTeam;
    } catch (error) {
        console.error('Error loading team data:', error);
        const activeFallback = getActiveMembers(fallbackData.team);
        renderTeam(activeFallback);
        renderWorkload(activeFallback);
        teamCache = activeFallback;
    }
}

loadTeam().then(() => {
    loadSprintTrends();
});

function setSprintOverviewText(selector, value) {
    const node = document.querySelector(selector);
    if (node) node.textContent = value || '--';
}

function parseSprintPeriod(period = '') {
    const [startRaw = '', endRaw = ''] = String(period || '').split(/\s+to\s+/i);
    const clean = value => String(value || '').trim().replace(/-+$/, '');
    const start = clean(startRaw);
    const end = clean(endRaw);
    return { start, end };
}

function parseIsoDate(value = '') {
    const match = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return Number.isNaN(date.getTime()) ? null : date;
}

function formatSprintDate(value = '') {
    const date = parseIsoDate(value);
    if (!date) return value || '--';
    return new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: '2-digit',
        year: 'numeric'
    }).format(date);
}

function getSprintDurationLabel(start = '', end = '') {
    const startDate = parseIsoDate(start);
    const endDate = parseIsoDate(end);
    if (!startDate || !endDate) return '10 work days';
    if (endDate < startDate) return '10 work days';

    let workDays = 0;
    const current = new Date(startDate);
    while (current <= endDate) {
        const day = current.getDay();
        if (day !== 0 && day !== 6) {
            workDays += 1;
        }
        current.setDate(current.getDate() + 1);
    }

    return `${workDays} work day${workDays === 1 ? '' : 's'}`;
}

function normalizeSprintNote(value) {
    if (Array.isArray(value)) {
        return value.filter(Boolean).join(' ');
    }
    return String(value || '').trim();
}

function normalizeSprintNoteList(value) {
    if (Array.isArray(value)) {
        return value.map(item => String(item || '').trim()).filter(Boolean);
    }

    const text = String(value || '').trim();
    return text ? [text] : [];
}

function setSprintOverviewList(selector, items = []) {
    const node = document.querySelector(selector);
    if (!node) return;

    const normalizedItems = normalizeSprintNoteList(items);
    node.replaceChildren();

    if (!normalizedItems.length) {
        const item = document.createElement('li');
        item.textContent = 'No notes recorded yet.';
        node.appendChild(item);
        return;
    }

    normalizedItems.forEach(text => {
        const item = document.createElement('li');
        item.textContent = text;
        node.appendChild(item);
    });
}

function getSprintFallbackDescription(metaEntry = {}) {
    const name = metaEntry?.name || 'Selected sprint';
    const focus = name.replace(/^Sprint\s*\d+\s*[-·:]?\s*/i, '').trim();
    return focus
        ? `Development sprint focused on ${focus}. This view summarizes the delivery window, Jira activity, outcomes, and follow-up improvements for the team.`
        : 'This view summarizes the delivery window, Jira activity, outcomes, and follow-up improvements for the team.';
}

function getSprintRetrospectiveHref(metaEntry = {}) {
    const retrospective = metaEntry.retrospective || {};
    const value = metaEntry.retrospectiveUrl
        || metaEntry.retrospectiveFile
        || retrospective.url
        || retrospective.file
        || '';
    const href = String(value || '').trim();
    if (!href) return '';
    if (/^(https?:)?\/\//i.test(href) || href.startsWith('./') || href.startsWith('../')) {
        return href;
    }
    return `./data/${href}`;
}

function isValidRetrospectiveUrl(value = '') {
    const href = String(value || '').trim();
    if (!href) return false;
    if (/^(https?:)?\/\//i.test(href)) {
        try {
            new URL(href.startsWith('//') ? `https:${href}` : href);
            return true;
        } catch (error) {
            return false;
        }
    }
    return href.startsWith('./') || href.startsWith('../') || !/[\s<>]/.test(href);
}

function summarizeSprintCsv(rows = []) {
    if (!rows.length) return '';
    const header = rows[0].map(cell => String(cell || '').trim());
    const dataRows = rows.slice(1);
    const statusIndex = getStatusIndex(header);
    const pointsIndex = getStoryPointIndex(header);
    const total = dataRows.length;
    let completed = 0;
    let blocked = 0;
    let active = 0;
    let totalPoints = 0;
    let completedPoints = 0;

    dataRows.forEach(row => {
        const status = statusIndex >= 0 ? String(row[statusIndex] || '').trim() : '';
        const statusKey = normalizeStatusKey(status);
        const points = pointsIndex >= 0 ? Number(row[pointsIndex]) || 0 : 0;
        totalPoints += points;
        if (isCompletedStatus(status)) {
            completed += 1;
            completedPoints += points;
        } else if (statusKey.includes('block')) {
            blocked += 1;
        } else if (statusKey.includes('progress') || statusKey.includes('review')) {
            active += 1;
        }
    });

    const remaining = Math.max(total - completed, 0);
    const pointLabel = totalPoints > 0
        ? ` ${completedPoints} of ${totalPoints} story points are completed or ready for deployment.`
        : '';
    return `CSV snapshot: ${total} Jira records, ${completed} completed, ${active} active, ${blocked} blocked, and ${remaining} still open.${pointLabel}`;
}

function summarizeSprintImprovements(rows = []) {
    if (!rows.length) return '';
    const header = rows[0].map(cell => String(cell || '').trim());
    const dataRows = rows.slice(1);
    const statusIndex = getStatusIndex(header);
    const pointsIndex = getStoryPointIndex(header);
    let blocked = 0;
    let open = 0;
    let missingEstimate = 0;

    dataRows.forEach(row => {
        const status = statusIndex >= 0 ? String(row[statusIndex] || '').trim() : '';
        const statusKey = normalizeStatusKey(status);
        if (!isCompletedStatus(status)) open += 1;
        if (statusKey.includes('block')) blocked += 1;
        if (pointsIndex >= 0 && !(Number(row[pointsIndex]) > 0)) missingEstimate += 1;
    });

    const notes = [];
    if (blocked > 0) {
        notes.push(`Review ${blocked} blocked item${blocked === 1 ? '' : 's'} earlier in the sprint and make ownership explicit.`);
    }
    if (open > 0) {
        notes.push(`Tighten scope and daily follow-up for ${open} open item${open === 1 ? '' : 's'} before the next sprint closes.`);
    }
    if (missingEstimate > 0) {
        notes.push(`Add story point estimates to ${missingEstimate} item${missingEstimate === 1 ? '' : 's'} to improve planning accuracy.`);
    }

    return notes.join(' ');
}

function updateSprintOverview(metaEntry = {}, sprint = null, csvRows = []) {
    const { start, end } = parseSprintPeriod(metaEntry.period || '');
    const name = metaEntry.name || sprint?.name || 'Selected Sprint';
    const description = normalizeSprintNote(metaEntry.description)
        || normalizeSprintNote(sprint?.description)
        || getSprintFallbackDescription(metaEntry);
    const summary = normalizeSprintNote(metaEntry.summary)
        || normalizeSprintNote(metaEntry.finalSummary)
        || normalizeSprintNote(sprint?.summary)
        || summarizeSprintCsv(csvRows)
        || 'Sprint outcome summary will appear here once Jira data or retrospective notes are available.';
    const improvements = normalizeSprintNote(metaEntry.improvements)
        || normalizeSprintNote(metaEntry.improvementNotes)
        || normalizeSprintNote(sprint?.improvements)
        || summarizeSprintImprovements(csvRows)
        || 'No improvement notes recorded yet. Add improvements or a retrospective link in data/sprints.json for this sprint.';
    const retrospectiveLink = document.querySelector('[data-sprint-retrospective]');
    const retrospectiveIndicator = document.querySelector('[data-sprint-retrospective-indicator]');
    const retrospectiveHref = getSprintRetrospectiveHref(metaEntry);
    const hasValidRetrospective = isValidRetrospectiveUrl(retrospectiveHref);

    setSprintOverviewText('[data-sprint-overview-name]', name);
    setSprintOverviewText('[data-sprint-description]', description);
    setSprintOverviewText('[data-sprint-start-date]', formatSprintDate(start));
    setSprintOverviewText('[data-sprint-end-date]', formatSprintDate(end));
    setSprintOverviewText('[data-sprint-duration]', getSprintDurationLabel(start, end));
    setSprintOverviewText('[data-sprint-goal-met]', metaEntry.goalMet || sprint?.goalMet || '--');
    setSprintOverviewText('[data-sprint-summary]', summary);
    setSprintOverviewText('[data-sprint-improvements]', improvements);
    setSprintOverviewList('[data-sprint-key-achievements]', metaEntry.keyAchievements || sprint?.keyAchievements);
    setSprintOverviewList('[data-sprint-blockers-risks]', metaEntry.blockersRisks || sprint?.blockersRisks);
    setSprintOverviewList('[data-sprint-scope-changes]', metaEntry.scopeChanges || sprint?.scopeChanges);
    setSprintOverviewList('[data-sprint-recommendations]', metaEntry.recommendations || sprint?.recommendations);

    if (retrospectiveLink) {
        if (hasValidRetrospective) {
            retrospectiveLink.href = retrospectiveHref;
            retrospectiveLink.hidden = false;
        } else {
            retrospectiveLink.hidden = true;
            retrospectiveLink.removeAttribute('href');
        }
    }

    if (retrospectiveIndicator) {
        retrospectiveIndicator.hidden = !hasValidRetrospective;
    }
}

function setSprintOverviewExpanded(isExpanded) {
    const overview = document.querySelector('[data-sprint-overview]');
    const toggle = document.querySelector('[data-sprint-overview-toggle]');
    const details = document.querySelector('[data-sprint-overview-details]');
    if (!overview || !toggle || !details) return;

    overview.classList.toggle('is-collapsed', !isExpanded);
    details.hidden = !isExpanded;
    toggle.setAttribute('aria-expanded', String(isExpanded));
    toggle.textContent = isExpanded ? 'Hide details' : 'Show details';
}

function bindSprintOverviewToggle() {
    const toggle = document.querySelector('[data-sprint-overview-toggle]');
    if (!toggle || toggle.dataset.bound) return;

    toggle.addEventListener('click', () => {
        const isExpanded = toggle.getAttribute('aria-expanded') === 'true';
        setSprintOverviewExpanded(!isExpanded);
    });
    toggle.dataset.bound = 'true';
    setSprintOverviewExpanded(false);
}

async function loadSprintTrends() {
    const selectEl = document.getElementById('globalSprintSelect');
    const chartCanvas = document.getElementById('sprintTrendChart');
    if (!selectEl || !chartCanvas) return;
    bindSprintOverviewToggle();

    try {
        const metaResponse = await fetch('./data/sprints.json');
        const metaData = metaResponse.ok ? await metaResponse.json() : {};
        const sprintMeta = metaData.sprints || [];
        const sprints = sprintMeta;
        if (!sprintMeta.length) {
            console.error('No sprint metadata found in sprints.json');
            return;
        }

        const optionsSource = sprintMeta;
        const optionsHtml = optionsSource.map((s, idx) => `<option value="${idx}">${s.name}</option>`).join('');
        selectEl.innerHTML = optionsHtml;

        // A sprint is only shown by default when it is BOTH configured in sprints.json
        // AND its CSV export exists in data/sprints-csv. Otherwise fall back to the
        // previous sprint that has both (e.g. Sprint 28 is listed but not exported yet).
        let defaultIdx = optionsSource.length - 1;
        for (; defaultIdx >= 0; defaultIdx--) {
            const csvFile = optionsSource[defaultIdx]?.csvFile;
            if (!csvFile) continue;
            try {
                const rows = await loadCsvRows(`./data/${csvFile}`);
                if (rows.length) break;
            } catch (error) {
                console.warn(`Sprint "${optionsSource[defaultIdx].name}" has no CSV export yet, showing the previous sprint:`, csvFile);
            }
        }
        if (defaultIdx < 0) defaultIdx = optionsSource.length - 1;
        selectEl.value = String(defaultIdx);

        const resolveSprintData = (idx) => {
            const metaEntry = optionsSource[idx] || null;
            if (!metaEntry) return { metaEntry: null, sprint: null };
            const matched = sprints.find(s => s.name === metaEntry.name) || null;
            return { metaEntry, sprint: matched };
        };

        const render = async () => {
            const requestId = ++sprintOverviewRequestId;
            const idx = Number(selectEl.value) || 0;
            const { metaEntry, sprint } = resolveSprintData(idx);
            const filteredTeam = getSelectedTeamMembers(teamCache);
            updateSprintOverview(metaEntry, sprint);
            updateMetricsForSprint(sprint);
            updateStatusOverview(sprint, filteredTeam);
            updateWorkloadForSprint(sprint, filteredTeam);
            updateMemberStatusesForSprint(sprint, filteredTeam);
            renderSprintSummaries(sprints, filteredTeam);
            loadSprint3SummaryChart(sprintMeta, filteredTeam);
            loadCsvStatusSummaryForAllSprints(sprintMeta, filteredTeam);
            loadBugsSection(optionsSource, idx, filteredTeam);
            loadBlockersSection(optionsSource, filteredTeam);
            await updateMemberVelocityForSprint(sprint, metaEntry, filteredTeam);
            if (metaEntry?.csvFile) {
                const csvPath = `./data/${metaEntry.csvFile}`;
                loadCsvRows(csvPath)
                    .then(rows => {
                        if (requestId === sprintOverviewRequestId) {
                            updateSprintOverview(metaEntry, sprint, rows);
                        }
                    })
                    .catch(error => {
                        console.warn('Unable to load CSV for sprint overview:', csvPath, error);
                    });
                loadCsvTable(csvPath);
                const previousSprints = optionsSource
                    .slice(0, idx)
                    .filter(entry => entry?.csvFile)
                    .slice(-PREVIOUS_SPRINTS_IN_BUBBLE_CHART)
                    .reverse()
                    .map(entry => ({ name: entry.name, csvPath: `./data/${entry.csvFile}` }));
                loadCsvMemberTrendForSprint(csvPath, filteredTeam);
                loadCsvStoryPointMatrixForSprint(csvPath, filteredTeam, {
                    sprintName: metaEntry.name,
                    previousSprints
                });
            } else {
                loadCsvTable(null);
                loadCsvMemberTrendForSprint(null, filteredTeam);
                loadCsvStoryPointMatrixForSprint(null, filteredTeam);
            }
        };

        if (!isTotalLabelsReady) {
            loadAccumulatedWordClouds(sprintMeta);
        }
        updateHighestMemberVelocity(sprintMeta, teamCache);

        buildMemberFilter(teamCache, render);
        selectEl.addEventListener('change', render);
        render();
    } catch (error) {
        console.error('Error loading sprint tasks:', error);
    }
}

function parseCsv(text = '') {
    const normalized = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
    const len = normalized.length;
    const rows = [];
    let row = [];
    let value = '';
    let inQuotes = false;
    let i = 0;

    while (i < len) {
        const char = normalized[i];

        if (inQuotes) {
            if (char === '"') {
                if (normalized[i + 1] === '"') {
                    value += '"';
                    i += 2;
                } else {
                    inQuotes = false;
                    i++;
                }
            } else {
                // Jump to next quote without iterating char-by-char
                const nextQuote = normalized.indexOf('"', i + 1);
                if (nextQuote === -1) {
                    value += normalized.slice(i);
                    i = len;
                } else {
                    value += normalized.slice(i, nextQuote);
                    i = nextQuote;
                }
            }
            continue;
        }

        if (char === '"') {
            inQuotes = true;
            i++;
        } else if (char === ',') {
            row.push(value);
            value = '';
            i++;
        } else if (char === '\n') {
            row.push(value);
            rows.push(row);
            row = [];
            value = '';
            i++;
        } else if (char === '\r') {
            i++;
        } else {
            // Scan ahead to next delimiter without char-by-char iteration
            let j = i + 1;
            while (j < len) {
                const c = normalized.charCodeAt(j);
                // 34=", 44=,, 10=\n, 13=\r
                if (c === 34 || c === 44 || c === 10 || c === 13) break;
                j++;
            }
            value += normalized.slice(i, j);
            i = j;
        }
    }

    if (value.length || row.length) {
        row.push(value);
        rows.push(row);
    }

    return rows;
}

const csvCache = new Map();

function buildCsvFetchUrls(csvPath = '') {
    const raw = String(csvPath || '').trim();
    if (!raw) return [];
    const encoded = encodeURI(raw);
    const encodedParens = encoded.replace(/[()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const urls = [encoded];
    if (encodedParens !== encoded) urls.push(encodedParens);
    return urls;
}

async function loadCsvRows(csvPath) {
    if (!csvPath) return [];
    if (csvCache.has(csvPath)) return csvCache.get(csvPath);

    const urls = buildCsvFetchUrls(csvPath);
    let response = null;
    let lastError = null;
    for (const url of urls) {
        try {
            const attempt = await fetch(url);
            if (attempt.ok) {
                response = attempt;
                break;
            }
            lastError = new Error(`HTTP ${attempt.status}`);
        } catch (error) {
            lastError = error;
        }
    }
    if (!response) throw lastError || new Error('CSV fetch failed');
    const text = await response.text();
    const rows = parseCsv(text).filter(row =>
        row.some(cell => String(cell || '').trim().length > 0)
    );
    if (!rows.length) {
        csvCache.set(csvPath, []);
        return [];
    }

    const statusColIndex = rows[0].findIndex(cell => String(cell || '').trim().toLowerCase() === 'status');
    if (statusColIndex >= 0) {
        for (let i = 1; i < rows.length; i += 1) {
            if (rows[i][statusColIndex] != null) rows[i][statusColIndex] = canonicalizeStatus(rows[i][statusColIndex]);
        }
    }

    const maxCols = Math.max(...rows.map(r => r.length));
    const normalizedRows = rows.map(row => {
        if (row.length < maxCols) {
            return row.concat(Array(maxCols - row.length).fill(''));
        }
        return row;
    });

    csvCache.set(csvPath, normalizedRows);
    return normalizedRows;
}

function escHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function renderCsvTable(table, header, rows, visibleColumnIndexes = null) {
    if (!table) return;
    const thead = table.querySelector('thead') || table.createTHead();
    const tbody = table.querySelector('tbody') || table.createTBody();
    const indexes = Array.isArray(visibleColumnIndexes) && visibleColumnIndexes.length
        ? visibleColumnIndexes
        : header.map((_, idx) => idx);

    thead.innerHTML = `<tr>${indexes.map(idx => `<th>${escHtml(header[idx] || `Col ${idx + 1}`)}</th>`).join('')}</tr>`;
    tbody.innerHTML = rows.map(row =>
        `<tr>${indexes.map(idx => `<td>${escHtml(row[idx])}</td>`).join('')}</tr>`
    ).join('');
}

function groupCsvLabelColumns(header = [], rows = []) {
    const labelIndexes = header
        .map((cell, idx) => String(cell || '').trim().toLowerCase() === 'labels' ? idx : -1)
        .filter(idx => idx >= 0);

    if (labelIndexes.length <= 1) {
        return { header, rows };
    }

    const labelIndexSet = new Set(labelIndexes);
    const firstLabelIndex = labelIndexes[0];
    const retainedIndexes = header
        .map((_, idx) => idx)
        .filter(idx => idx === firstLabelIndex || !labelIndexSet.has(idx));
    const nextHeader = retainedIndexes.map(idx => header[idx]);
    const nextRows = rows.map(row => {
        const groupedLabels = labelIndexes
            .map(idx => String(row[idx] || '').trim())
            .filter(Boolean);

        return retainedIndexes.map(idx => idx === firstLabelIndex ? groupedLabels.join(', ') : row[idx]);
    });

    return { header: nextHeader, rows: nextRows };
}

function renderStoryPointMatrix(table, header, rows) {
    if (!table) return;
    const thead = table.querySelector('thead') || table.createTHead();
    const tbody = table.querySelector('tbody') || table.createTBody();

    if (!header.length) {
        thead.innerHTML = '';
        tbody.innerHTML = '';
        return;
    }

    thead.innerHTML = `<tr>${header.map((cell, idx) => {
        const className = idx === 0
            ? 'matrix-sticky'
            : idx === 1 || idx === 2
                ? 'matrix-number matrix-summary'
                : 'matrix-number';
        return `<th class="${className}">${escHtml(cell || `Col ${idx + 1}`)}</th>`;
    }).join('')}</tr>`;

    tbody.innerHTML = rows.map(row =>
        `<tr>${row.map((cell, idx) => {
            if (idx === 0) return `<th class="matrix-sticky">${escHtml(cell)}</th>`;
            if (idx === 1 || idx === 2) return `<td class="matrix-number matrix-summary">${escHtml(cell)}</td>`;
            const hot = (Number(cell) || 0) > 0 ? ' matrix-cell--hot' : '';
            return `<td class="matrix-number${hot}">${escHtml(cell)}</td>`;
        }).join('')}</tr>`
    ).join('');
}

function renderStoryPointStackedChart(canvas, stackedData = null) {
    if (!canvas || typeof Chart === 'undefined') return;
    if (storyPointStackedChart) {
        storyPointStackedChart.destroy();
        storyPointStackedChart = null;
    }

    const labels = stackedData?.labels || [];
    const datasets = stackedData?.datasets || [];
    if (!labels.length || !datasets.length) return;

    storyPointStackedChart = new Chart(canvas, {
        type: 'bar',
        data: { labels, datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    labels: {
                        color: '#d7d7d7',
                        font: {
                            family: 'Roboto Condensed',
                            size: 12,
                            weight: 'bold'
                        }
                    }
                },
                tooltip: {
                    mode: 'index',
                    intersect: false,
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    callbacks: {
                        label: context => {
                            if (context.datasetIndex !== 0) return null;
                            const memberIndex = context.dataIndex;
                            const rows = (context.chart.data.datasets || [])
                                .map(dataset => ({
                                    label: dataset.label,
                                    value: Number(dataset.data?.[memberIndex]) || 0
                                }))
                                .filter(row => row.value > 0);
                            const total = rows.reduce((sum, row) => sum + row.value, 0);
                            return [
                                `Total tasks: ${total}`,
                                ...rows.map(row => `${row.label}: ${row.value} tasks`)
                            ];
                        }
                    }
                }
            },
            interaction: {
                mode: 'index',
                intersect: false
            },
            scales: {
                x: {
                    stacked: true,
                    ticks: {
                        color: '#9e9e9e',
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    stacked: true,
                    beginAtZero: true,
                    title: {
                        display: true,
                        text: 'Number of tasks',
                        color: '#c9a85c',
                        font: { family: 'Roboto Condensed', size: 12, weight: 'bold' }
                    },
                    ticks: {
                        color: '#9e9e9e',
                        precision: 0,
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });
}

function bindBubbleHistoryToggle() {
    const toggle = document.getElementById('bubbleHistoryToggle');
    if (!toggle || toggle.dataset.bound) return;

    toggle.addEventListener('click', () => {
        showPreviousSprintBubbles = !showPreviousSprintBubbles;
        toggle.setAttribute('aria-pressed', String(showPreviousSprintBubbles));
        if (storyPointBubbleChart) {
            storyPointBubbleChart.setDatasetVisibility(1, showPreviousSprintBubbles);
            storyPointBubbleChart.update();
        }
    });
    toggle.dataset.bound = 'true';
}

function renderStoryPointBubbleChart(canvas, bubbleData = [], previousBubbleData = [], currentSprintName = 'Current sprint') {
    if (!canvas || typeof Chart === 'undefined') return;
    if (storyPointBubbleChart) {
        storyPointBubbleChart.destroy();
        storyPointBubbleChart = null;
    }

    const points = (bubbleData || []).filter(point => (Number(point.tasks) || 0) > 0);
    if (!points.length) return;

    const previousPoints = (previousBubbleData || []).filter(point => (Number(point.tasks) || 0) > 0);
    const allPoints = points.concat(previousPoints);
    const maxTasks = Math.max(...allPoints.map(point => Number(point.tasks) || 0), 1);
    const maxAverage = Math.max(...allPoints.map(point => Number(point.average) || 0), 1);

    const toBubble = (point, sprintName) => ({
        x: point.tasks,
        y: point.average,
        r: point.radius,
        member: point.member,
        sprint: sprintName,
        totalPoints: point.totalPoints
    });

    bindBubbleHistoryToggle();
    const historyToggle = document.getElementById('bubbleHistoryToggle');
    if (historyToggle) {
        historyToggle.hidden = !previousPoints.length;
        historyToggle.setAttribute('aria-pressed', String(showPreviousSprintBubbles));
    }

    storyPointBubbleChart = new Chart(canvas, {
        type: 'bubble',
        data: {
            datasets: [{
                label: 'Members',
                order: 0,
                data: points.map(point => toBubble(point, currentSprintName)),
                backgroundColor: points.map(point => `${point.color}99`),
                borderColor: points.map(point => point.color),
                borderWidth: 1.5
            }, {
                label: 'Previous sprints',
                order: 1,
                hidden: !showPreviousSprintBubbles,
                data: previousPoints.map(point => toBubble(point, point.sprint)),
                backgroundColor: previousPoints.map(point => `${point.color}4d`),
                borderColor: previousPoints.map(point => `${point.color}80`),
                borderWidth: 1.5
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    displayColors: false,
                    callbacks: {
                        title: items => {
                            const raw = items?.[0]?.raw || {};
                            return raw.sprint ? `${raw.member || 'Member'} · ${raw.sprint}` : (raw.member || 'Member');
                        },
                        label: context => {
                            const raw = context.raw || {};
                            return [
                                `Tasks: ${raw.x || 0}`,
                                `Avg SP / Task: ${formatVelocityValue(raw.y || 0)}`,
                                `Total SP: ${formatVelocityValue(raw.totalPoints || 0)}`
                            ];
                        }
                    }
                }
            },
            scales: {
                x: {
                    beginAtZero: true,
                    suggestedMax: maxTasks + 1,
                    title: {
                        display: true,
                        text: 'Tasks number',
                        color: '#c9a85c',
                        font: { family: 'Roboto Condensed', size: 12, weight: 'bold' }
                    },
                    ticks: {
                        color: '#9e9e9e',
                        precision: 0,
                        font: { family: 'Roboto Condensed', size: 11, weight: 'bold' }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    beginAtZero: true,
                    suggestedMax: maxAverage + 1,
                    title: {
                        display: true,
                        text: 'Avg SP / Task',
                        color: '#c9a85c',
                        font: { family: 'Roboto Condensed', size: 12, weight: 'bold' }
                    },
                    ticks: {
                        color: '#9e9e9e',
                        font: { family: 'Roboto Condensed', size: 11, weight: 'bold' }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });
}

function buildLabelMapFromCsv(rows = [], aliasMap = new Map()) {
    if (!rows.length) return new Map();

    const header = rows[0].map(cell => String(cell || '').trim());
    const assigneeIndex = header.findIndex(
        cell => cell.toLowerCase() === 'assignee'
    );
    const labelIndexes = header
        .map((cell, idx) => cell.toLowerCase().startsWith('labels') ? idx : -1)
        .filter(idx => idx >= 0);

    if (assigneeIndex < 0 || !labelIndexes.length) return new Map();

    const map = new Map();

    rows.slice(1).forEach(row => {
        const assignee = String(row[assigneeIndex] || '').trim();
        if (!assignee) return;

        const canonical = aliasMap.get(assignee) || assignee;
        const counts = map.get(canonical) || new Map();

        labelIndexes.forEach(idx => {
            const cell = String(row[idx] || '').trim();
            if (!cell) return;
            cell.split(/[,;]+/).forEach(label => {
                const value = label.trim();
                if (!value) return;
                counts.set(value, (counts.get(value) || 0) + 1);
            });
        });

        map.set(canonical, counts);
    });

    return map;
}

function sortStoryPointValues(values = []) {
    return values.sort((a, b) => {
        const aLabel = String(a || '').trim();
        const bLabel = String(b || '').trim();
        const aLower = aLabel.toLowerCase();
        const bLower = bLabel.toLowerCase();
        const aMissing = aLower === 'sin estimar';
        const bMissing = bLower === 'sin estimar';
        if (aMissing && !bMissing) return 1;
        if (bMissing && !aMissing) return -1;

        const aNum = Number(aLabel.replace(',', '.'));
        const bNum = Number(bLabel.replace(',', '.'));
        const numericPattern = /^[0-9]+([.,][0-9]+)?$/;
        const aIsNum = Number.isFinite(aNum) && numericPattern.test(aLabel);
        const bIsNum = Number.isFinite(bNum) && numericPattern.test(bLabel);
        if (aIsNum && bIsNum) return aNum - bNum;
        if (aIsNum) return -1;
        if (bIsNum) return 1;
        return aLabel.localeCompare(bLabel, 'es', { numeric: true, sensitivity: 'base' });
    });
}

function formatStoryPointDisplayLabel(rawLabel = '') {
    const label = String(rawLabel || '').trim();
    if (!label) return label;
    if (label.toLowerCase() === 'sin estimar') return 'Sin estimar';

    const numericValue = Number(label.replace(',', '.'));
    if (!Number.isFinite(numericValue)) return label;

    const size = storyPointSizeMap.get(numericValue);
    const displayValue = Number.isInteger(numericValue) ? String(numericValue) : String(numericValue);
    if (!size) return label;
    return `${size} (${displayValue})`;
}

function parseStoryPointValue(rawLabel = '') {
    const label = String(rawLabel || '').trim();
    const numericPattern = /^[0-9]+([.,][0-9]+)?$/;
    if (!numericPattern.test(label)) return null;

    const value = Number(label.replace(',', '.'));
    return Number.isFinite(value) ? value : null;
}

function buildStoryPointMatrixFromCsvRows(rows = [], teamMembers = []) {
    if (!rows.length) return { header: [], rows: [], total: 0, reason: 'empty' };
    if (hasNoSelectedMembers(teamMembers)) return { header: [], rows: [], total: 0, reason: 'no-data' };

    const header = rows[0].map(cell => String(cell || '').trim());
    const assigneeIndex = getAssigneeIndex(header);
    const statusIndex = getStatusIndex(header);
    const pointsIndex = getStoryPointIndex(header);

    if (assigneeIndex < 0 || pointsIndex < 0) {
        return { header: [], rows: [], total: 0, reason: 'missing-columns' };
    }

    const dataRows = rows.slice(1);
    const csvAssignees = assigneeIndex >= 0
        ? Array.from(new Set(
            dataRows
                .map(row => String(row[assigneeIndex] || '').trim())
                .filter(Boolean)
        ))
        : [];
    const aliasMap = buildAssigneeAliasMap(teamMembers, csvAssignees);
    const activeMembers = getActiveMembers(teamMembers);
    const activeNames = activeMembers.map(member => member?.name).filter(Boolean);
    const activeNameSet = new Set(activeNames);
    const memberColorMap = new Map(
        (teamMembers || []).map((member, idx) => [
            member?.name,
            member?.color || memberPalette[idx % memberPalette.length] || '#c9a85c'
        ])
    );

    const countsByMember = new Map();
    const totalsByMember = new Map();
    const pointsByMember = new Map();
    const estimatedTasksByMember = new Map();
    const storyPointSet = new Set();
    let total = 0;

    dataRows.forEach(row => {
        const rawAssignee = String(row[assigneeIndex] || '').trim();
        if (!rawAssignee) return;
        const canonical = aliasMap.get(rawAssignee) || rawAssignee;
        if (activeNameSet.size && !activeNameSet.has(canonical)) return;

        if (statusIndex >= 0) {
            const status = String(row[statusIndex] || '').trim();
            if (!status) return;
            if (status.toLowerCase() !== 'done') return;
        }

        const rawPoints = String(row[pointsIndex] || '').trim();
        const pointsLabel = rawPoints ? rawPoints : 'Sin estimar';
        storyPointSet.add(pointsLabel);

        const counts = countsByMember.get(canonical) || new Map();
        counts.set(pointsLabel, (counts.get(pointsLabel) || 0) + 1);
        countsByMember.set(canonical, counts);
        totalsByMember.set(canonical, (totalsByMember.get(canonical) || 0) + 1);

        const numericPoints = parseStoryPointValue(rawPoints);
        if (numericPoints !== null) {
            pointsByMember.set(canonical, (pointsByMember.get(canonical) || 0) + numericPoints);
            estimatedTasksByMember.set(canonical, (estimatedTasksByMember.get(canonical) || 0) + 1);
        }

        total += 1;
    });

    if (!storyPointSet.size || !countsByMember.size) {
        return { header: [], rows: [], total, reason: 'no-data' };
    }

    const sortedPoints = sortStoryPointValues(Array.from(storyPointSet));
    const extras = Array.from(countsByMember.keys()).filter(name => !activeNameSet.has(name));
    extras.sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
    const allMembers = activeNames.concat(extras);
    const sortedMembers = allMembers.slice().sort((a, b) => {
        const totalA = totalsByMember.get(a) || 0;
        const totalB = totalsByMember.get(b) || 0;
        if (totalB !== totalA) return totalB - totalA;
        return a.localeCompare(b, 'es', { sensitivity: 'base' });
    });

    const bubbleData = [];
    const matrixRows = sortedMembers.map((name, idx) => {
        const counts = countsByMember.get(name) || new Map();
        const estimatedTasks = estimatedTasksByMember.get(name) || 0;
        const totalPoints = pointsByMember.get(name) || 0;
        const average = estimatedTasks ? totalPoints / estimatedTasks : 0;
        const displayAverage = formatVelocityValue(average);
        const taskCount = totalsByMember.get(name) || 0;
        const values = sortedPoints.map(point => counts.get(point) || 0);
        bubbleData.push({
            member: name,
            tasks: taskCount,
            average,
            totalPoints,
            radius: Math.max(7, Math.min(24, 6 + Math.sqrt(totalPoints) * 1.6)),
            color: memberColorMap.get(name) || memberPalette[idx % memberPalette.length] || '#c9a85c'
        });
        return [name, taskCount, displayAverage, ...values];
    });

    const displayPoints = sortedPoints.map(formatStoryPointDisplayLabel);
    const stackedData = {
        labels: sortedMembers,
        datasets: sortedPoints.map((point, idx) => {
            const size = getStoryPointSizeLabel(point);
            const color = size
                ? storyPointSizeColorMap[size]
                : memberPalette[idx % memberPalette.length] || '#9e9e9e';
            return {
                label: displayPoints[idx] || String(point || `Size ${idx + 1}`),
                data: sortedMembers.map(name => countsByMember.get(name)?.get(point) || 0),
                backgroundColor: `${color}cc`,
                borderColor: color,
                borderWidth: 1,
                stack: 'story-point-size'
            };
        })
    };

    return {
        header: ['Member', 'Tasks number', 'Avg SP / Task', ...displayPoints],
        rows: matrixRows,
        total,
        bubbleData,
        stackedData
    };
}

function parseCsvDate(value = '') {
    const raw = String(value || '').trim();
    if (!raw) return null;

    const isoMatch = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    }

    const match = raw.match(/(\d{1,2})\/([A-Za-z]{3})\/(\d{2,4})/);
    if (!match) return null;

    const day = Number(match[1]);
    const monthKey = match[2].toLowerCase();
    const yearRaw = match[3];
    const monthMap = {
        jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
        jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
    };
    const month = monthMap[monthKey];
    if (month == null) return null;

    const yearNum = Number(yearRaw.length === 2 ? `20${yearRaw}` : yearRaw);
    if (!yearNum || Number.isNaN(yearNum)) return null;

    const date = new Date(yearNum, month, day);
    if (Number.isNaN(date.getTime())) return null;
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

function getSprintDayCountFromCsvRows(rows = []) {
    if (!rows.length) return 0;

    const header = rows[0].map(cell => String(cell || '').trim());
    const headerLower = header.map(cell => cell.toLowerCase());
    const findIndex = (predicate) => headerLower.findIndex(predicate);
    const updatedIndex = findIndex(cell => cell === 'updated');
    const createdIndex = findIndex(cell => cell === 'created');
    const startIndex = findIndex(cell => cell.includes('start date'));
    const dueIndex = findIndex(cell => cell === 'due date');
    const dateIndexes = [updatedIndex, createdIndex, startIndex, dueIndex].filter(idx => idx >= 0);
    if (!dateIndexes.length) return 0;

    const days = new Set();
    rows.slice(1).forEach(row => {
        const dateRaw = dateIndexes
            .map(idx => row[idx])
            .find(val => String(val || '').trim().length > 0);
        const dateKey = parseCsvDate(dateRaw);
        if (dateKey) days.add(dateKey);
    });

    return days.size;
}

function buildTrendDataFromCsvRows(rows = [], teamMembers = []) {
    if (!rows.length) return null;
    if (hasNoSelectedMembers(teamMembers)) return null;

    const header = rows[0].map(cell => String(cell || '').trim());
    const headerLower = header.map(cell => cell.toLowerCase());

    const findIndex = (predicate) => headerLower.findIndex(predicate);
    const assigneeIndex = findIndex(cell => cell === 'assignee');
    const statusIndex = findIndex(cell => cell === 'status' || cell.includes('status'));
    const pointsIndex = findIndex(cell => cell.includes('story point'));
    const updatedIndex = findIndex(cell => cell === 'updated');
    const createdIndex = findIndex(cell => cell === 'created');
    const startIndex = findIndex(cell => cell.includes('start date'));
    const dueIndex = findIndex(cell => cell === 'due date');

    if (statusIndex < 0 || pointsIndex < 0) return null;

    const dataRows = rows.slice(1);
    const csvAssignees = assigneeIndex >= 0
        ? Array.from(new Set(
            dataRows
                .map(row => String(row[assigneeIndex] || '').trim())
                .filter(Boolean)
        ))
        : [];
    const aliasMap = buildAssigneeAliasMap(teamMembers, csvAssignees);
    const activeNames = new Set((teamMembers || []).map(member => member?.name).filter(Boolean));

    const dateMap = new Map();
    const seenStates = new Set();
    const dateIndexes = [updatedIndex, createdIndex, startIndex, dueIndex].filter(idx => idx >= 0);

    dataRows.forEach(row => {
        if (assigneeIndex >= 0 && activeNames.size) {
            const rawAssignee = String(row[assigneeIndex] || '').trim();
            if (!rawAssignee) return;
            const canonical = aliasMap.get(rawAssignee) || rawAssignee;
            if (!activeNames.has(canonical)) return;
        }

        const status = String(row[statusIndex] || '').trim();
        if (!status) return;

        const dateRaw = dateIndexes.map(idx => row[idx]).find(val => String(val || '').trim().length > 0);
        const dateKey = parseCsvDate(dateRaw);
        if (!dateKey) return;

        const pointsValue = String(row[pointsIndex] || '').replace(',', '.');
        const points = Number(pointsValue) || 0;

        if (!dateMap.has(dateKey)) dateMap.set(dateKey, {});
        const acc = dateMap.get(dateKey);
        acc[status] = (acc[status] || 0) + points;
        seenStates.add(status);
    });

    if (!dateMap.size) return null;

    const labels = Array.from(dateMap.keys()).sort((a, b) => new Date(a) - new Date(b));
    const states = statusOrder.filter(s => seenStates.has(s)).concat(
        Array.from(seenStates).filter(s => !statusOrder.includes(s))
    );

    const datasets = states.map(state => {
        const color = statusColorMap[state] || '#6ec5ff';
        const data = labels.map(day => dateMap.get(day)?.[state] || 0);
        return {
            label: state,
            data,
            borderColor: color,
            backgroundColor: color + 'cc',
            borderWidth: 1.2,
            barPercentage: 0.7,
            categoryPercentage: 0.7,
            stack: 'status'
        };
    });

    return { labels, datasets };
}

function buildStatusTotalsFromCsvRows(rows = [], teamMembers = []) {
    if (!rows.length) return { counts: {}, states: [], memberCount: 0 };
    if (hasNoSelectedMembers(teamMembers)) return { counts: {}, states: [], memberCount: 0 };

    const header = rows[0].map(cell => String(cell || '').trim());
    const headerLower = header.map(cell => cell.toLowerCase());
    const assigneeIndex = headerLower.findIndex(cell => cell === 'assignee');
    const statusIndex = headerLower.findIndex(cell => cell === 'status' || cell.includes('status'));
    const pointsIndex = headerLower.findIndex(cell => cell.includes('story point'));

    if (statusIndex < 0 || pointsIndex < 0) return { counts: {}, states: [], memberCount: 0 };

    const dataRows = rows.slice(1);
    const csvAssignees = assigneeIndex >= 0
        ? Array.from(new Set(
            dataRows
                .map(row => String(row[assigneeIndex] || '').trim())
                .filter(Boolean)
        ))
        : [];
    const aliasMap = buildAssigneeAliasMap(teamMembers, csvAssignees);
    const activeNames = new Set((teamMembers || []).map(member => member?.name).filter(Boolean));

    const counts = {};
    const states = new Set();
    const members = new Set();

    dataRows.forEach(row => {
        let canonical = null;
        if (assigneeIndex >= 0 && activeNames.size) {
            const rawAssignee = String(row[assigneeIndex] || '').trim();
            if (!rawAssignee) return;
            canonical = aliasMap.get(rawAssignee) || rawAssignee;
            if (!activeNames.has(canonical)) return;
        }

        const status = String(row[statusIndex] || '').trim();
        if (!status) return;
        const pointsValue = String(row[pointsIndex] || '').replace(',', '.');
        const points = Number(pointsValue) || 0;
        counts[status] = (counts[status] || 0) + points;
        states.add(status);
        if (canonical) members.add(canonical);
    });

    return { counts, states: Array.from(states), memberCount: members.size };
}

function buildMemberDatasetsFromCsvRows(rows = [], teamMembers = []) {
    if (!rows.length) return { labels: [], datasets: [] };
    if (hasNoSelectedMembers(teamMembers)) return { labels: [], datasets: [] };

    const header = rows[0].map(cell => String(cell || '').trim());
    const headerLower = header.map(cell => cell.toLowerCase());
    const assigneeIndex = headerLower.findIndex(cell => cell === 'assignee');
    const statusIndex = headerLower.findIndex(cell => cell === 'status' || cell.includes('status'));
    const pointsIndex = headerLower.findIndex(cell => cell.includes('story point'));
    const updatedIndex = headerLower.findIndex(cell => cell === 'updated');

    if (assigneeIndex < 0 || statusIndex < 0 || pointsIndex < 0 || updatedIndex < 0) {
        return { labels: [], datasets: [] };
    }

    const dataRows = rows.slice(1);
    const csvAssignees = Array.from(new Set(
        dataRows
            .map(row => String(row[assigneeIndex] || '').trim())
            .filter(Boolean)
    ));
    const aliasMap = buildAssigneeAliasMap(teamMembers, csvAssignees);
    const activeMembers = (teamMembers || []).filter(isActiveMember);
    const activeNames = new Set(activeMembers.map(member => member?.name).filter(Boolean));

    const datesSet = new Set();
    const byMemberDate = new Map();
    const totalsByMember = new Map();
    let hasCompletedStatus = false;

    dataRows.forEach(row => {
        const status = String(row[statusIndex] || '').trim();
        if (!status) return;
        if (isCompletedStatus(status)) {
            const pointsValue = String(row[pointsIndex] || '').replace(',', '.');
            const points = Number(pointsValue) || 0;
            if (points > 0) hasCompletedStatus = true;
        }
    });

    const includeAllStatuses = !hasCompletedStatus;

    dataRows.forEach(row => {
        const rawAssignee = String(row[assigneeIndex] || '').trim();
        if (!rawAssignee) return;
        const canonical = aliasMap.get(rawAssignee) || rawAssignee;
        if (!activeNames.has(canonical)) return;

        const status = String(row[statusIndex] || '').trim();
        if (!status) return;
        if (!includeAllStatuses && !isCompletedStatus(status)) return;

        const dateKey = parseCsvDate(row[updatedIndex]);
        if (!dateKey) return;

        const pointsValue = String(row[pointsIndex] || '').replace(',', '.');
        const points = Number(pointsValue) || 0;
        if (!Number.isFinite(points) || points <= 0) return;

        datesSet.add(dateKey);
        if (!byMemberDate.has(canonical)) byMemberDate.set(canonical, new Map());
        const dateMap = byMemberDate.get(canonical);
        dateMap.set(dateKey, (dateMap.get(dateKey) || 0) + points);
        totalsByMember.set(canonical, (totalsByMember.get(canonical) || 0) + points);
    });

    const labels = Array.from(datesSet).sort((a, b) => new Date(a) - new Date(b));
    const nameColorMap = Object.fromEntries((teamCache || []).map(m => [m.name, m.color]));

    const datasets = activeMembers.map((member, idx) => {
        const name = member?.name || `Member ${idx + 1}`;
        const color = nameColorMap[name] || member?.color || memberPalette[idx % memberPalette.length] || '#c9a85c';
        const perDate = byMemberDate.get(name) || new Map();
        let running = 0;
        const data = labels.map(day => {
            running += Number(perDate.get(day)) || 0;
            return running;
        });
        const total = totalsByMember.get(name) || 0;
        const totals = labels.map(() => total);

        return {
            label: name,
            data,
            totals,
            borderColor: color,
            backgroundColor: color + '33',
            borderWidth: 2.2,
            tension: 0.35,
            pointRadius: 5,
            pointBackgroundColor: '#111',
            pointBorderColor: color,
            pointBorderWidth: 2,
            pointHoverRadius: 7,
            fill: false
        };
    });

    return { labels, datasets };
}

async function loadCsvStatusSummaryForAllSprints(sprintMeta = [], teamMembers = []) {
    if (!Array.isArray(sprintMeta) || !sprintMeta.length) return;
    const chartCanvas = document.getElementById('sprintTrendChart');
    if (!chartCanvas) return;

    const results = await Promise.all(sprintMeta.map(async entry => {
        const name = entry?.name || 'Sprint';
        const csvFile = entry?.csvFile ? `./data/${entry.csvFile}` : '';
        if (!csvFile) return { name, counts: {}, states: [], memberCount: 0 };
        try {
            const rows = await loadCsvRows(csvFile);
            const { counts, states, memberCount } = buildStatusTotalsFromCsvRows(rows, teamMembers);
            return { name, counts, states, memberCount };
        } catch (error) {
            console.warn('CSV not found for sprint status summary:', csvFile, error);
            return { name, counts: {}, states: [], memberCount: 0 };
        }
    }));

    const labels = results.map(r => r.name);
    const memberCounts = results.map(r => r.memberCount);
    const countsBySprint = results.map(r => r.counts);
    const seenStates = new Set(results.flatMap(r => r.states));

    const states = statusOrder.filter(s => seenStates.has(s)).concat(
        Array.from(seenStates).filter(s => !statusOrder.includes(s))
    );

    const datasets = states.map(state => {
        const color = statusColorMap[state] || '#6ec5ff';
        const data = countsBySprint.map(counts => counts[state] || 0);
        return {
            label: state,
            data,
            borderColor: color,
            backgroundColor: color + 'cc',
            borderWidth: 1.2,
            barPercentage: 0.7,
            categoryPercentage: 0.7,
            stack: 'status'
        };
    });

    renderTrendChart(chartCanvas, labels, datasets, memberCounts);
}

async function loadCsvMemberTrendForSprint(csvPathOverride, teamMembers = []) {
    const chartCanvas = document.getElementById('memberTrendChart');
    if (!chartCanvas) return;
    if (csvPathOverride === null) {
        renderMemberChart(chartCanvas, [], []);
        return;
    }

    try {
        const csvPath = csvPathOverride || './data/sprints-csv/Sprint Summary export (Jira).csv';
        const normalizedRows = await loadCsvRows(csvPath);
        const trendData = buildMemberDatasetsFromCsvRows(normalizedRows, teamMembers);
        renderMemberChart(chartCanvas, trendData.labels, trendData.datasets);
    } catch (error) {
        console.error('Error loading CSV member trend:', error);
    }
}

function updateWordClouds() {
    document.querySelectorAll('[data-member-card]').forEach(card => {
        const name = card.getAttribute('data-member-card') || '';
        const body = card.querySelector('.word-cloud-body');
        if (!body) return;
        const mode = card.dataset.wordcloudMode || 'current';
        body.innerHTML = getWordCloudMarkupForMember(name, mode);
    });
}

function normalizeName(value = '') {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function buildExplicitAliasMapFromTeam(teamMembers = []) {
    const map = new Map();
    (teamMembers || []).forEach(member => {
        const name = member?.name;
        if (!name) return;
        const aliases = member?.csvAliases || member?.csvAlias || [];
        const list = Array.isArray(aliases) ? aliases : [aliases];
        list.forEach(alias => {
            const normalized = normalizeName(alias);
            if (!alias || !normalized) return;
            map.set(normalized, name);
        });
    });
    return map;
}

// Cache of normalized team member names — invalidated when the team reference changes.
let _teamNormalizedCache = null;
let _teamNormalizedRef = null;

function getTeamNormalized(teamMembers) {
    if (_teamNormalizedRef !== teamMembers) {
        _teamNormalizedCache = (teamMembers || [])
            .map(member => ({
                name: member?.name || '',
                normalized: normalizeName(member?.name || '')
            }))
            .filter(entry => entry.name && entry.normalized);
        _teamNormalizedRef = teamMembers;
    }
    return _teamNormalizedCache;
}

function buildAssigneeAliasMap(teamMembers = [], csvAssignees = []) {
    const teamNormalized = getTeamNormalized(teamMembers);

    const aliasMap = new Map();
    (csvAssignees || []).forEach(assignee => {
        const normalizedAssignee = normalizeName(assignee);
        if (!normalizedAssignee) return;

        if (explicitAssigneeAliases.has(normalizedAssignee)) {
            aliasMap.set(assignee, explicitAssigneeAliases.get(normalizedAssignee));
            return;
        }

        let match = teamNormalized.find(entry => entry.normalized === normalizedAssignee);

        if (!match) {
            const matches = teamNormalized.filter(entry =>
                normalizedAssignee.includes(entry.normalized) ||
                entry.normalized.includes(normalizedAssignee)
            );
            if (matches.length) {
                match = matches.sort((a, b) => b.normalized.length - a.normalized.length)[0];
            }
        }

        aliasMap.set(assignee, match ? match.name : assignee);
    });

    return aliasMap;
}

function getAssigneeIndex(header = []) {
    return header.findIndex(
        cell => String(cell || '').trim().toLowerCase() === 'assignee'
    );
}

function getStatusIndex(header = []) {
    return header.findIndex(
        cell => String(cell || '').trim().toLowerCase() === 'status'
    );
}

function getStoryPointIndex(header = []) {
    const normalized = header.map(cell => String(cell || '').trim().toLowerCase());
    const exact = normalized.findIndex(cell => cell === 'custom field (story point estimate)');
    if (exact >= 0) return exact;
    const estimate = normalized.findIndex(cell => cell.includes('story point estimate'));
    if (estimate >= 0) return estimate;
    return normalized.findIndex(cell => cell.includes('story point'));
}

function buildMemberDoneTotalsFromCsvRows(rows = [], teamMembers = []) {
    if (!rows.length) return null;
    if (hasNoSelectedMembers(teamMembers)) return new Map();

    const header = rows[0].map(cell => String(cell || '').trim());
    const assigneeIndex = getAssigneeIndex(header);
    const statusIndex = getStatusIndex(header);
    const pointsIndex = getStoryPointIndex(header);

    if (assigneeIndex < 0 || statusIndex < 0 || pointsIndex < 0) return null;

    const dataRows = rows.slice(1);
    const csvAssignees = Array.from(new Set(
        dataRows
            .map(row => String(row[assigneeIndex] || '').trim())
            .filter(Boolean)
    ));
    const aliasMap = buildAssigneeAliasMap(teamMembers, csvAssignees);
    const activeMembers = (teamMembers || []).filter(isActiveMember);
    const activeNames = new Set(activeMembers.map(member => member?.name).filter(Boolean));

    const totals = new Map();

    dataRows.forEach(row => {
        const rawAssignee = String(row[assigneeIndex] || '').trim();
        if (!rawAssignee) return;
        const canonical = aliasMap.get(rawAssignee) || rawAssignee;
        if (activeNames.size && !activeNames.has(canonical)) return;

        const status = String(row[statusIndex] || '').trim();
        if (!status) return;
        if (status.toLowerCase() !== 'done') return;

        const pointsValue = String(row[pointsIndex] || '').replace(',', '.');
        const points = Number(pointsValue) || 0;
        if (!Number.isFinite(points) || points <= 0) return;

        totals.set(canonical, (totals.get(canonical) || 0) + points);
    });

    return totals;
}

function buildAssigneeOptions(selectEl, teamMembers = [], csvAssignees = [], aliasMap = new Map()) {
    if (!selectEl) return;
    const teamNames = (teamMembers || []).map(member => member?.name).filter(Boolean);
    const options = Array.from(new Set(teamNames)).sort((a, b) => a.localeCompare(b));
    const html = ['<option value="all">All</option>']
        .concat(options.map(name => `<option value="${name}">${name}</option>`))
        .join('');
    selectEl.innerHTML = html;
}

function buildStatusOptions(selectEl, statuses = []) {
    if (!selectEl) return;
    const options = Array.from(new Set(statuses)).sort((a, b) => a.localeCompare(b));
    const html = ['<option value="all">All</option>']
        .concat(options.map(status => `<option value="${status}">${status}</option>`))
        .join('');
    selectEl.innerHTML = html;
}

function getCsvColumnKey(header, index) {
    return `${index}:${String(header || '').trim() || `Col ${index + 1}`}`;
}

function isDefaultCsvVisibleColumn(header = '') {
    return defaultCsvVisibleColumns.has(String(header || '').trim().toLowerCase());
}

function resetCsvVisibleColumns() {
    csvTableState.visibleColumns = new Set(
        csvTableState.header
            .map((header, idx) => ({ header, idx }))
            .filter(({ header }) => isDefaultCsvVisibleColumn(header))
            .map(({ header, idx }) => getCsvColumnKey(header, idx))
    );
}

function showAllCsvColumns() {
    csvTableState.visibleColumns = new Set(
        csvTableState.header.map((header, idx) => getCsvColumnKey(header, idx))
    );
}

function getSelectedCsvColumnIndexes(header = []) {
    if (!csvTableState.visibleColumns.size) return header.map((_, idx) => idx);
    const indexes = header
        .map((cell, idx) => ({ idx, key: getCsvColumnKey(cell, idx) }))
        .filter(entry => csvTableState.visibleColumns.has(entry.key))
        .map(entry => entry.idx);
    return indexes.length ? indexes : header.map((_, idx) => idx);
}

function renderCsvColumnsMenu() {
    const listEl = document.querySelector('[data-csv-columns-list]');
    if (!listEl) return;

    listEl.innerHTML = '';
    csvTableState.header.forEach((header, idx) => {
        const key = getCsvColumnKey(header, idx);
        const item = document.createElement('div');
        item.className = 'columns-menu__item';

        const label = document.createElement('label');
        label.className = 'columns-menu__label';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'columns-menu__checkbox';
        checkbox.checked = csvTableState.visibleColumns.has(key);
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) {
                csvTableState.visibleColumns.add(key);
            } else {
                csvTableState.visibleColumns.delete(key);
            }
            applyCsvFilters();
        });

        const text = document.createElement('span');
        text.className = 'columns-menu__text';
        text.textContent = header || `Col ${idx + 1}`;

        label.append(checkbox, text);
        item.appendChild(label);
        listEl.appendChild(item);
    });
}

function setCsvColumnsMenuOpen(isOpen) {
    const menuEl = document.querySelector('[data-csv-columns-menu]');
    const toggleEl = document.querySelector('[data-csv-columns-toggle]');
    if (!menuEl || !toggleEl) return;

    menuEl.hidden = !isOpen;
    toggleEl.setAttribute('aria-expanded', String(isOpen));
}

function toggleCsvColumnsMenu() {
    const menuEl = document.querySelector('[data-csv-columns-menu]');
    setCsvColumnsMenuOpen(Boolean(menuEl?.hidden));
}

function bindCsvColumnsControl() {
    const controlEl = document.querySelector('[data-csv-columns-control]');
    const toggleEl = document.querySelector('[data-csv-columns-toggle]');
    const selectAllEl = document.querySelector('[data-csv-columns-select-all]');
    const resetEl = document.querySelector('[data-csv-columns-reset]');

    if (toggleEl && !toggleEl.dataset.bound) {
        toggleEl.addEventListener('click', toggleCsvColumnsMenu);
        toggleEl.dataset.bound = 'true';
    }

    if (selectAllEl && !selectAllEl.dataset.bound) {
        selectAllEl.addEventListener('click', () => {
            showAllCsvColumns();
            renderCsvColumnsMenu();
            applyCsvFilters();
        });
        selectAllEl.dataset.bound = 'true';
    }

    if (resetEl && !resetEl.dataset.bound) {
        resetEl.addEventListener('click', () => {
            resetCsvVisibleColumns();
            renderCsvColumnsMenu();
            applyCsvFilters();
        });
        resetEl.dataset.bound = 'true';
    }

    if (controlEl && !controlEl.dataset.bound) {
        document.addEventListener('click', event => {
            if (!controlEl.contains(event.target)) {
                setCsvColumnsMenuOpen(false);
            }
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') setCsvColumnsMenuOpen(false);
        });
        controlEl.dataset.bound = 'true';
    }
}

function filterCsvRowsByAssignee(rows = [], assigneeIndex, selected, aliasMap = new Map()) {
    if (!rows.length) return [];
    if (assigneeIndex < 0 || !selected || selected === 'all') return rows;
    return rows.filter(row => {
        const raw = String(row[assigneeIndex] || '').trim();
        const canonical = aliasMap.get(raw) || raw;
        return canonical === selected;
    });
}

function filterCsvRowsByStatus(rows = [], statusIndex, selected) {
    if (!rows.length) return [];
    if (statusIndex < 0 || !selected || selected === 'all') return rows;
    const selectedNorm = String(selected || '').trim().toLowerCase();
    return rows.filter(row => String(row[statusIndex] || '').trim().toLowerCase() === selectedNorm);
}

function applyCsvFilters() {
    const table = document.getElementById('csv-records-table');
    const messageEl = document.querySelector('[data-csv-message]');
    const countEl = document.querySelector('[data-csv-count]');
    const selectEl = document.querySelector('[data-csv-assignee]');
    const statusEl = document.querySelector('[data-csv-status]');
    if (!table) return;

    const selectedAssignee = selectEl?.value || 'all';
    const selectedStatus = statusEl?.value || 'all';
    const filteredByAssignee = filterCsvRowsByAssignee(
        csvTableState.rows,
        csvTableState.assigneeIndex,
        selectedAssignee,
        csvTableState.assigneeAliases
    );
    const filteredRows = filterCsvRowsByStatus(
        filteredByAssignee,
        csvTableState.statusIndex,
        selectedStatus
    );
    const visibleColumnIndexes = getSelectedCsvColumnIndexes(csvTableState.header);
    renderCsvTable(table, csvTableState.header, filteredRows, visibleColumnIndexes);

    if (countEl) countEl.textContent = String(filteredRows.length);
    if (messageEl) {
        messageEl.style.display = filteredRows.length ? 'none' : 'block';
        messageEl.textContent = filteredRows.length ? '' : 'No records for the selected filter.';
    }
}

function getPeriodEndDate(period = '') {
    const matches = String(period).match(/\\d{4}-\\d{2}-\\d{2}/g) || [];
    if (!matches.length) return null;
    const end = matches[matches.length - 1];
    const date = new Date(`${end}T23:59:59`);
    return Number.isNaN(date.getTime()) ? null : date;
}

function mergeLabelMaps(target = new Map(), source = new Map()) {
    source.forEach((countsMap, assignee) => {
        const dest = target.get(assignee) || new Map();
        countsMap.forEach((count, label) => {
            dest.set(label, (dest.get(label) || 0) + count);
        });
        target.set(assignee, dest);
    });
    return target;
}

async function buildLabelMapForCsv(csvPath, teamMembers = []) {
    const normalizedRows = await loadCsvRows(csvPath);
    if (!normalizedRows.length) return new Map();

    const header = normalizedRows[0] || [];
    const dataRows = normalizedRows.slice(1);
    const assigneeIndex = getAssigneeIndex(header);
    const csvAssignees = assigneeIndex >= 0
        ? Array.from(new Set(
            dataRows
                .map(row => String(row[assigneeIndex] || '').trim())
                .filter(Boolean)
        ))
        : [];
    const assigneeAliases = buildAssigneeAliasMap(teamMembers, csvAssignees);
    return buildLabelMapFromCsv(normalizedRows, assigneeAliases);
}

async function loadAccumulatedWordClouds(sprintMeta = []) {
    if (!Array.isArray(sprintMeta) || !sprintMeta.length) return;
    const today = new Date();
    const eligible = sprintMeta.filter(entry => {
        const endDate = getPeriodEndDate(entry?.period);
        return !endDate || endDate <= today;
    });

    const csvFiles = Array.from(new Set(
        eligible
            .map(entry => entry?.csvFile)
            .filter(Boolean)
    ));

    const aggregate = new Map();
    for (const csvFile of csvFiles) {
        try {
            const map = await buildLabelMapForCsv(`./data/${csvFile}`, teamCache);
            mergeLabelMaps(aggregate, map);
        } catch (error) {
            console.warn('CSV not found for accumulated labels:', csvFile, error);
        }
    }

    labelMapByAssigneeTotal = aggregate;
    isTotalLabelsReady = true;
    updateWordClouds();
}

async function loadCsvTable(csvPathOverride) {
    const table = document.getElementById('csv-records-table');
    const messageEl = document.querySelector('[data-csv-message]');
    const countEl = document.querySelector('[data-csv-count]');
    const filterEl = document.querySelector('[data-csv-assignee]');
    const statusEl = document.querySelector('[data-csv-status]');
    if (!table) return;

    if (messageEl) messageEl.textContent = 'Loading CSV...';
    if (csvPathOverride === null) {
        csvTableState.header = [];
        csvTableState.rows = [];
        csvTableState.assigneeIndex = -1;
        csvTableState.assigneeAliases = new Map();
        csvTableState.statusIndex = -1;
        renderCsvTable(table, [], []);
        if (countEl) countEl.textContent = '0';
        if (filterEl) filterEl.innerHTML = '<option value="all">All</option>';
        if (statusEl) statusEl.innerHTML = '<option value="all">All</option>';
        if (messageEl) {
            messageEl.style.display = 'block';
            messageEl.textContent = 'No CSV export configured for this sprint.';
        }
        return;
    }

    try {
        const csvPath = csvPathOverride || './data/sprints-csv/Sprint Summary export (Jira).csv';
        const normalizedRows = await loadCsvRows(csvPath);
        if (!normalizedRows.length) {
            if (messageEl) messageEl.textContent = 'No records available.';
            if (countEl) countEl.textContent = '0';
            return;
        }

        const header = normalizedRows[0] || [];
        const dataRows = normalizedRows.slice(1);
        const assigneeIndex = getAssigneeIndex(header);
        const statusIndex = getStatusIndex(header);
        const csvAssignees = assigneeIndex >= 0
            ? Array.from(new Set(
                dataRows
                    .map(row => String(row[assigneeIndex] || '').trim())
                    .filter(Boolean)
            ))
            : [];
        const csvStatuses = statusIndex >= 0
            ? Array.from(new Set(
                dataRows
                    .map(row => String(row[statusIndex] || '').trim())
                    .filter(Boolean)
            ))
            : [];

        const assigneeAliases = buildAssigneeAliasMap(teamCache, csvAssignees);
        const activeNames = new Set((teamCache || []).map(member => member?.name).filter(Boolean));
        const filteredRows = assigneeIndex >= 0
            ? dataRows.filter(row => {
                const raw = String(row[assigneeIndex] || '').trim();
                const canonical = assigneeAliases.get(raw) || raw;
                return activeNames.has(canonical);
            })
            : dataRows;
        const filteredAssignees = assigneeIndex >= 0
            ? Array.from(new Set(
                filteredRows
                    .map(row => String(row[assigneeIndex] || '').trim())
                    .filter(Boolean)
            ))
            : [];
        const filteredStatuses = statusIndex >= 0
            ? Array.from(new Set(
                filteredRows
                    .map(row => String(row[statusIndex] || '').trim())
                    .filter(Boolean)
            ))
            : [];
        const normalizedFilteredRows = [header, ...filteredRows];
        const selectedNames = getSelectedMemberNameSet(teamCache);
        const tableRows = assigneeIndex >= 0
            ? filteredRows.filter(row => {
                const raw = String(row[assigneeIndex] || '').trim();
                const canonical = assigneeAliases.get(raw) || raw;
                return selectedNames.has(canonical);
            })
            : filteredRows;
        const tableStatuses = statusIndex >= 0
            ? Array.from(new Set(
                tableRows
                    .map(row => String(row[statusIndex] || '').trim())
                    .filter(Boolean)
            ))
            : [];
        const tableData = groupCsvLabelColumns(header, tableRows);
        const tableAssigneeIndex = getAssigneeIndex(tableData.header);
        const tableStatusIndex = getStatusIndex(tableData.header);

        csvTableState.header = tableData.header;
        csvTableState.rows = tableData.rows;
        csvTableState.assigneeIndex = tableAssigneeIndex;
        csvTableState.assigneeAliases = assigneeAliases;
        csvTableState.statusIndex = tableStatusIndex;
        resetCsvVisibleColumns();

        labelMapByAssigneeCurrent = buildLabelMapFromCsv(normalizedFilteredRows, assigneeAliases);
        isCurrentLabelsReady = true;
        updateWordClouds();

        buildAssigneeOptions(filterEl, getSelectedTeamMembers(teamCache), filteredAssignees, assigneeAliases);
        buildStatusOptions(statusEl, tableStatuses.length ? tableStatuses : (filteredStatuses.length ? filteredStatuses : csvStatuses));
        renderCsvColumnsMenu();
        bindCsvColumnsControl();
        if (filterEl && !filterEl.dataset.bound) {
            filterEl.addEventListener('change', applyCsvFilters);
            filterEl.dataset.bound = 'true';
        }
        if (statusEl && !statusEl.dataset.bound) {
            statusEl.addEventListener('change', applyCsvFilters);
            statusEl.dataset.bound = 'true';
        }

        if (filterEl) filterEl.value = 'all';
        if (statusEl) {
            const hasDone = Array.from(statusEl.options || []).some(opt => opt.value === 'Done');
            statusEl.value = hasDone ? 'Done' : 'all';
        }
        applyCsvFilters();
    } catch (error) {
        console.error('Error loading CSV:', error);
        if (messageEl) messageEl.textContent = 'Unable to load the CSV.';
    }
}

async function loadPreviousSprintBubbles(previousSprints = [], teamMembers = []) {
    const results = await Promise.all(previousSprints.map(async ({ name, csvPath }) => {
        try {
            const rows = await loadCsvRows(csvPath);
            const { bubbleData = [] } = buildStoryPointMatrixFromCsvRows(rows, teamMembers);
            return bubbleData.map(point => ({ ...point, sprint: name }));
        } catch (error) {
            console.warn('Unable to load previous sprint bubbles:', csvPath, error);
            return [];
        }
    }));
    return results.flat();
}

async function loadCsvStoryPointMatrixForSprint(csvPathOverride, teamMembers = [], { sprintName = 'Current sprint', previousSprints = [] } = {}) {
    const table = document.getElementById('storypoint-matrix-table');
    const stackedCanvas = document.getElementById('storypointStackedChart');
    const bubbleCanvas = document.getElementById('storypointBubbleChart');
    const messageEl = document.querySelector('[data-matrix-message]');
    const countEl = document.querySelector('[data-matrix-count]');
    if (!table && !stackedCanvas && !bubbleCanvas) return;

    if (messageEl) messageEl.textContent = 'Loading matrix...';
    if (csvPathOverride === null) {
        renderStoryPointMatrix(table, [], []);
        renderStoryPointStackedChart(stackedCanvas, null);
        renderStoryPointBubbleChart(bubbleCanvas, []);
        if (countEl) countEl.textContent = '0';
        if (messageEl) {
            messageEl.style.display = 'block';
            messageEl.textContent = 'No CSV export configured for this sprint.';
        }
        return;
    }

    try {
        const csvPath = csvPathOverride || './data/sprints-csv/Sprint Summary export (Jira).csv';
        const normalizedRows = await loadCsvRows(csvPath);
        if (!normalizedRows.length) {
            renderStoryPointMatrix(table, [], []);
            renderStoryPointStackedChart(stackedCanvas, null);
            renderStoryPointBubbleChart(bubbleCanvas, []);
            if (messageEl) {
                messageEl.style.display = 'block';
                messageEl.textContent = 'No records available.';
            }
            if (countEl) countEl.textContent = '0';
            return;
        }

        const { header, rows, total, reason, bubbleData, stackedData } = buildStoryPointMatrixFromCsvRows(normalizedRows, teamMembers);
        renderStoryPointMatrix(table, header, rows);
        renderStoryPointStackedChart(stackedCanvas, stackedData);
        const previousBubbleData = await loadPreviousSprintBubbles(previousSprints, teamMembers);
        renderStoryPointBubbleChart(bubbleCanvas, bubbleData, previousBubbleData, sprintName);
        if (countEl) countEl.textContent = String(total || 0);
        if (messageEl) {
            if (rows.length) {
                messageEl.style.display = 'none';
                messageEl.textContent = '';
            } else {
                messageEl.style.display = 'block';
                messageEl.textContent = reason === 'missing-columns'
                    ? 'Assignee or Story point estimate columns not found in the CSV.'
                    : 'No Done tasks for this sprint.';
            }
        }
    } catch (error) {
        console.error('Error loading story point matrix:', error);
        renderStoryPointMatrix(table, [], []);
        renderStoryPointStackedChart(stackedCanvas, null);
        renderStoryPointBubbleChart(bubbleCanvas, []);
        if (messageEl) {
            messageEl.style.display = 'block';
            messageEl.textContent = 'Unable to load the matrix.';
        }
        if (countEl) countEl.textContent = '0';
    }
}

// ===== Bugs section =====
const BUGS_SPRINT_WINDOW = 12;
const bugCostStorageKey = 'jiraReport.bugCostPerPoint';
const bugColors = { open: '#ff7a6b', closed: '#1fce88', pct: '#f5d469', points: '#4b8cff', n1: '#6ec5ff', n2: '#f5d469', n3: '#ff7a6b' };
const bugPriorityOrder = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
const bugCharts = {};
let bugsState = null;
let bugsRequestId = 0;

function getBugCostPerPoint() {
    const value = Number(document.getElementById('bugCostPerPoint')?.value);
    return Number.isFinite(value) && value > 0 ? value : 0;
}

function formatBugNumber(value, digits = 0) {
    return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function analyzeBugsFromRows(rows = [], selectedNames = null) {
    if (!rows.length) return null;
    const headerLower = rows[0].map(cell => String(cell || '').trim().toLowerCase());
    const idx = name => headerLower.findIndex(cell => cell === name);
    const typeIdx = idx('issue type');
    const statusIdx = idx('status');
    const pointsIdx = headerLower.findIndex(cell => cell.includes('story point'));
    if (typeIdx < 0 || statusIdx < 0) return null;
    const keyIdx = idx('issue key');
    const summaryIdx = idx('summary');
    const assigneeIdx = idx('assignee');
    const priorityIdx = idx('priority');
    const timeIdx = idx('time spent');
    const createdIdx = idx('created');
    const labelIdxs = headerLower.map((cell, i) => (cell === 'labels' ? i : -1)).filter(i => i >= 0);
    const sprintIdxs = headerLower.map((cell, i) => (cell === 'sprint' ? i : -1)).filter(i => i >= 0);

    const dataRows = rows.slice(1);
    const csvAssignees = assigneeIdx >= 0
        ? Array.from(new Set(dataRows.map(r => String(r[assigneeIdx] || '').trim()).filter(Boolean)))
        : [];
    const aliasMap = buildAssigneeAliasMap(getActiveMembers(teamCache), csvAssignees);
    const today = new Date();
    const toNumber = value => Number(String(value || '').replace(',', '.')) || 0;

    let issues = 0;
    let issuePoints = 0;
    const bugs = [];
    const blockers = [];
    const statusByKey = new Map();
    const all = [];
    dataRows.forEach(row => {
        const rawAssignee = assigneeIdx >= 0 ? String(row[assigneeIdx] || '').trim() : '';
        const assignee = rawAssignee ? (aliasMap.get(rawAssignee) || rawAssignee) : 'Unassigned';
        if (selectedNames && !selectedNames.has(assignee)) return;

        const points = pointsIdx >= 0 ? toNumber(row[pointsIdx]) : 0;
        const status = String(row[statusIdx] || '').trim();
        const sprintsLived = Math.max(1, sprintIdxs.filter(i => String(row[i] || '').trim()).length);
        issues += 1;
        issuePoints += points;
        all.push({ status, points, sprintsLived, done: isCompletedStatus(status) });
        if (keyIdx >= 0 && row[keyIdx]) statusByKey.set(String(row[keyIdx]).trim(), status);
        const isBug = String(row[typeIdx] || '').trim().toLowerCase() === 'bug';
        const isBlocked = normalizeStatusKey(status).includes('block');
        if (!isBug && !isBlocked) return;

        const createdKey = createdIdx >= 0 ? parseCsvDate(row[createdIdx]) : null;
        const ageDays = createdKey ? Math.max(0, Math.floor((today - new Date(createdKey)) / 86400000)) : null;
        const labels = Array.from(new Set(
            labelIdxs.map(i => String(row[i] || '').trim()).filter(l => l && l.toLowerCase() !== 'bug')
        ));
        if (isBlocked) {
            blockers.push({
                key: keyIdx >= 0 ? String(row[keyIdx] || '').trim() : '',
                type: String(row[typeIdx] || '').trim() || 'Issue',
                summary: summaryIdx >= 0 ? String(row[summaryIdx] || '').trim() : '',
                assignee,
                status,
                priority: priorityIdx >= 0 ? (String(row[priorityIdx] || '').trim() || 'None') : 'None',
                points,
                estimated: points > 0,
                created: createdKey || '',
                ageDays,
                sprintsLived
            });
        }
        if (!isBug) return;
        bugs.push({
            key: keyIdx >= 0 ? String(row[keyIdx] || '').trim() : '',
            summary: summaryIdx >= 0 ? String(row[summaryIdx] || '').trim() : '',
            assignee,
            status,
            priority: priorityIdx >= 0 ? (String(row[priorityIdx] || '').trim() || 'None') : 'None',
            points,
            estimated: points > 0,
            seconds: timeIdx >= 0 ? toNumber(row[timeIdx]) : 0,
            ageDays,
            labels,
            sprintsLived,
            done: isCompletedStatus(status)
        });
    });

    return { issues, issuePoints, bugs, blockers, statusByKey, all };
}

function summarizeBugs(analysis) {
    const bugs = analysis?.bugs || [];
    const open = bugs.filter(b => !b.done);
    const ages = open.map(b => b.ageDays).filter(a => a != null);
    const bugPoints = bugs.reduce((sum, b) => sum + b.points, 0);
    return {
        total: bugs.length,
        open: open.length,
        closed: bugs.length - open.length,
        issues: analysis?.issues || 0,
        issuePoints: analysis?.issuePoints || 0,
        bugPoints,
        unestimated: bugs.filter(b => !b.estimated).length,
        carried: bugs.filter(b => b.sprintsLived > 1).length,
        carriedOpen: open.filter(b => b.sprintsLived > 1).length,
        buckets: [
            bugs.filter(b => b.sprintsLived === 1).length,
            bugs.filter(b => b.sprintsLived === 2).length,
            bugs.filter(b => b.sprintsLived >= 3).length
        ],
        avgAge: ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : 0,
        oldestAge: ages.length ? Math.max(...ages) : 0,
        seconds: bugs.reduce((sum, b) => sum + b.seconds, 0),
        withTime: bugs.filter(b => b.seconds > 0).length
    };
}

function summarizeSprintPoints(analysis) {
    const all = analysis?.all || [];
    const sum = list => list.reduce((acc, item) => acc + item.points, 0);
    const key = item => normalizeStatusKey(item.status);
    const done = all.filter(i => i.done);
    const blocked = all.filter(i => key(i).includes('block'));
    const carried = all.filter(i => i.sprintsLived > 1);
    return {
        issues: all.length,
        committed: sum(all),
        unestimated: all.filter(i => i.points <= 0).length,
        donePoints: sum(done),
        doneIssues: done.length,
        openPoints: sum(all.filter(i => !i.done)),
        blockedPoints: sum(blocked),
        blockedIssues: blocked.length,
        carriedPoints: sum(carried),
        carriedIssues: carried.length
    };
}

function getBusinessDaysLeft(period = '') {
    const match = String(period).match(/(\d{4}-\d{2}-\d{2})\s*(?:to|-|–)\s*(\d{4}-\d{2}-\d{2})/);
    if (!match) return null;
    const end = new Date(`${match[2]}T23:59:59`);
    const cursor = new Date();
    cursor.setHours(0, 0, 0, 0);
    if (cursor > end) return 0;
    let days = 0;
    while (cursor <= end) {
        const dow = cursor.getDay();
        if (dow !== 0 && dow !== 6) days += 1;
        cursor.setDate(cursor.getDate() + 1);
    }
    return days;
}

function renderStoryPointKpis(current, previousDone = [], period = '') {
    const container = document.querySelector('[data-sp-kpis]');
    if (!container) return;
    if (!current) {
        container.innerHTML = '';
        return;
    }
    const pctDone = current.committed ? (current.donePoints / current.committed) * 100 : 0;
    const pctCarried = current.committed ? (current.carriedPoints / current.committed) * 100 : 0;
    const prev = previousDone.filter(v => v > 0);
    const prevAvg = prev.length ? prev.reduce((a, b) => a + b, 0) / prev.length : 0;
    const delta = prevAvg ? ((current.donePoints - prevAvg) / prevAvg) * 100 : null;
    const daysLeft = getBusinessDaysLeft(period);

    const tiles = [
        { label: 'Committed SP', value: formatBugNumber(current.committed, 1), note: `${current.issues} issues${current.unestimated ? ` · ${current.unestimated} unestimated` : ''}`, tip: 'Total story points of every issue in the sprint, whatever its status.' },
        { label: 'Completed SP', value: formatBugNumber(current.donePoints, 1), note: `${formatBugNumber(pctDone, 1)}% of committed · ${current.doneIssues} issues`, tip: 'Story points in Done + Ready for Deployment.' },
        { label: 'Remaining SP', value: formatBugNumber(current.openPoints, 1), note: `${formatBugNumber(100 - pctDone, 1)}% of committed`, tip: 'Story points not yet Done or Ready for Deployment.' },
        { label: 'Blocked SP', value: formatBugNumber(current.blockedPoints, 1), note: `${current.blockedIssues} blocked issues`, alert: current.blockedPoints > 0, tip: 'Story points of issues in a Blocked status.' },
        { label: 'Vs recent average', value: delta == null ? '—' : `${delta >= 0 ? '+' : ''}${formatBugNumber(delta, 0)}%`, note: prev.length ? `avg of last ${prev.length} sprints: ${formatBugNumber(prevAvg, 0)} SP` : 'no previous sprints', alert: delta != null && delta < -15, tip: 'Completed story points compared with the average completed in the previous sprints (up to 5).' },
        { label: 'Carried over SP', value: formatBugNumber(current.carriedPoints, 1), note: `${current.carriedIssues} issues · ${formatBugNumber(pctCarried, 1)}% of committed`, alert: pctCarried > 25, tip: 'Story points of issues that already appeared in an earlier sprint.' }
    ];
    if (daysLeft != null) {
        const pace = daysLeft > 0 ? current.openPoints / daysLeft : null;
        tiles.push({
            label: 'Working days left',
            value: `${daysLeft}d`,
            note: daysLeft === 0 ? 'sprint ended' : `needs ${formatBugNumber(pace, 1)} SP/day to finish`,
            tip: 'Weekdays left until the sprint end date (today included) and the daily pace needed to finish the remaining story points.'
        });
    }
    container.innerHTML = tiles.map(t => `
        <div class="bug-kpi${t.alert ? ' bug-kpi--alert' : ''}" title="${escHtml(t.tip)}">
            <div class="bug-kpi__label">${escHtml(t.label)}</div>
            <div class="bug-kpi__value">${escHtml(String(t.value))}</div>
            <div class="bug-kpi__note">${escHtml(t.note)}</div>
        </div>`).join('');
}

function renderBugChart(key, canvasId, config) {
    if (bugCharts[key]) {
        bugCharts[key].destroy();
        delete bugCharts[key];
    }
    const canvas = document.getElementById(canvasId);
    if (!canvas || typeof Chart === 'undefined' || !config) return;
    bugCharts[key] = new Chart(canvas, config);
}

function bugAxis(extra = {}) {
    return {
        ticks: { color: '#9e9e9e', precision: 0, font: { family: 'Roboto Condensed', size: 11, weight: 'bold' } },
        grid: { color: 'rgba(255,255,255,0.08)' },
        ...extra
    };
}

function bugAxisTitle(text) {
    return { display: true, text, color: '#c9a85c', font: { family: 'Roboto Condensed', size: 12, weight: 'bold' } };
}

function bugChartOptions({ indexAxis = 'x', stacked = true, scales = {}, tooltipCallbacks = {} } = {}) {
    return {
        responsive: true,
        maintainAspectRatio: false,
        indexAxis,
        interaction: { mode: 'index', intersect: false },
        plugins: {
            legend: { labels: { color: '#d7d7d7', font: { family: 'Roboto Condensed', size: 12, weight: 'bold' } } },
            tooltip: {
                backgroundColor: 'rgba(26, 26, 26, 0.95)',
                borderColor: '#c9a85c',
                borderWidth: 1,
                titleColor: '#c9a85c',
                bodyColor: '#ffffff',
                callbacks: tooltipCallbacks
            }
        },
        scales: {
            x: bugAxis({ stacked }),
            y: bugAxis({ stacked, beginAtZero: true }),
            ...scales
        }
    };
}

function countBy(bugs, getKeys) {
    const map = new Map();
    bugs.forEach(bug => {
        getKeys(bug).forEach(name => {
            if (!map.has(name)) map.set(name, { open: 0, closed: 0 });
            map.get(name)[bug.done ? 'closed' : 'open'] += 1;
        });
    });
    return map;
}

function renderBugBreakdownChart(key, canvasId, entries, { horizontal = false } = {}) {
    if (!entries.length) {
        renderBugChart(key, canvasId, null);
        return;
    }
    renderBugChart(key, canvasId, {
        type: 'bar',
        data: {
            labels: entries.map(([name]) => name),
            datasets: [
                { label: 'Open', data: entries.map(([, v]) => v.open), backgroundColor: bugColors.open + 'cc', borderColor: bugColors.open, borderWidth: 1.2, stack: 'bugs' },
                { label: 'Closed', data: entries.map(([, v]) => v.closed), backgroundColor: bugColors.closed + 'cc', borderColor: bugColors.closed, borderWidth: 1.2, stack: 'bugs' }
            ]
        },
        options: bugChartOptions({
            indexAxis: horizontal ? 'y' : 'x',
            scales: horizontal
                ? { x: bugAxis({ stacked: true, beginAtZero: true, title: bugAxisTitle('Bugs') }), y: bugAxis({ stacked: true }) }
                : { y: bugAxis({ stacked: true, beginAtZero: true, title: bugAxisTitle('Bugs') }) }
        })
    });
}

function renderBugKpis(current, costPerPoint) {
    const container = document.querySelector('[data-bug-kpis]');
    if (!container) return;
    if (!current) {
        container.innerHTML = '';
        return;
    }
    const pctIssues = current.issues ? (current.total / current.issues) * 100 : 0;
    const pctPoints = current.issuePoints ? (current.bugPoints / current.issuePoints) * 100 : 0;
    const tiles = [
        { label: 'Bugs', value: current.total, note: `${formatBugNumber(pctIssues, 1)}% of ${current.issues} issues` },
        { label: 'Open', value: current.open, note: `${current.closed} closed / ready`, alert: current.open > 0 },
        { label: 'Bug story points', value: formatBugNumber(current.bugPoints, 1), note: `${formatBugNumber(pctPoints, 1)}% of sprint points${current.unestimated ? ` · ${current.unestimated} unestimated` : ''}` },
        { label: 'Carried over', value: current.carried, note: `${current.carriedOpen} still open`, alert: current.carriedOpen > 0 },
        { label: 'Avg age (open)', value: `${formatBugNumber(current.avgAge, 0)}d`, note: current.open ? `oldest ${current.oldestAge}d` : 'no open bugs' },
        { label: 'Hours logged', value: formatBugNumber(current.seconds / 3600, 1), note: `${current.withTime} of ${current.total} bugs have Time Spent` }
    ];
    if (costPerPoint > 0) {
        tiles.push({ label: 'Est. cost', value: formatBugNumber(current.bugPoints * costPerPoint, 0), note: `${formatBugNumber(current.bugPoints, 1)} pts × ${formatBugNumber(costPerPoint, 2)}` });
    }
    container.innerHTML = tiles.map(t => `
        <div class="bug-kpi${t.alert ? ' bug-kpi--alert' : ''}">
            <div class="bug-kpi__label">${escHtml(t.label)}</div>
            <div class="bug-kpi__value">${escHtml(String(t.value))}</div>
            <div class="bug-kpi__note">${escHtml(t.note)}</div>
        </div>`).join('');
}

function renderBugOpenTable(bugs = []) {
    const table = document.getElementById('bugs-open-table');
    if (!table) return;
    const open = bugs.filter(b => !b.done)
        .sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));
    if (!open.length) {
        table.innerHTML = '<tbody><tr><td>No open bugs in this sprint.</td></tr></tbody>';
        return;
    }
    const head = ['Key', 'Summary', 'Assignee', 'Priority', 'Status', 'SP', 'Age (d)', 'Sprints', 'Hours'];
    const body = open.map(b => `<tr>
        <td>${escHtml(b.key)}</td>
        <td class="bug-summary">${escHtml(b.summary)}</td>
        <td>${escHtml(b.assignee)}</td>
        <td>${escHtml(b.priority)}</td>
        <td>${escHtml(b.status)}</td>
        <td>${b.estimated ? formatBugNumber(b.points, 1) : '—'}</td>
        <td>${b.ageDays == null ? '—' : b.ageDays}</td>
        <td>${b.sprintsLived}</td>
        <td>${b.seconds ? formatBugNumber(b.seconds / 3600, 1) : '—'}</td>
    </tr>`).join('');
    table.innerHTML = `<thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body}</tbody>`;
}

function renderBugsFromState() {
    if (!bugsState) return;
    const { series, current } = bugsState;
    const costPerPoint = getBugCostPerPoint();
    const labels = series.map(s => s.name);

    renderBugKpis(current.summary, costPerPoint);
    renderBugOpenTable(current.bugs);

    // 1. Bugs per sprint (open vs closed) + % of issues
    renderBugChart('perSprint', 'bugsPerSprintChart', {
        type: 'bar',
        data: {
            labels,
            datasets: [
                { type: 'bar', label: 'Open', data: series.map(s => s.open), backgroundColor: bugColors.open + 'cc', borderColor: bugColors.open, borderWidth: 1.2, stack: 'bugs', yAxisID: 'y' },
                { type: 'bar', label: 'Closed', data: series.map(s => s.closed), backgroundColor: bugColors.closed + 'cc', borderColor: bugColors.closed, borderWidth: 1.2, stack: 'bugs', yAxisID: 'y' },
                { type: 'line', label: '% of issues', data: series.map(s => (s.issues ? +((s.total / s.issues) * 100).toFixed(1) : 0)), borderColor: bugColors.pct, backgroundColor: bugColors.pct, borderWidth: 2.2, tension: 0.3, pointRadius: 4, yAxisID: 'y1' }
            ]
        },
        options: bugChartOptions({
            scales: {
                y: bugAxis({ stacked: true, beginAtZero: true, title: bugAxisTitle('Bugs') }),
                y1: bugAxis({ position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, title: bugAxisTitle('% of issues') })
            }
        })
    });

    // 2. Capacity spent on bugs
    renderBugChart('capacity', 'bugsCapacityChart', {
        type: 'bar',
        data: {
            labels,
            datasets: [
                { type: 'bar', label: 'Bug story points', data: series.map(s => s.bugPoints), backgroundColor: bugColors.points + 'cc', borderColor: bugColors.points, borderWidth: 1.2, yAxisID: 'y' },
                { type: 'line', label: '% of sprint points', data: series.map(s => (s.issuePoints ? +((s.bugPoints / s.issuePoints) * 100).toFixed(1) : 0)), borderColor: bugColors.pct, backgroundColor: bugColors.pct, borderWidth: 2.2, tension: 0.3, pointRadius: 4, yAxisID: 'y1' }
            ]
        },
        options: bugChartOptions({
            stacked: false,
            scales: {
                y: bugAxis({ beginAtZero: true, title: bugAxisTitle('Story points') }),
                y1: bugAxis({ position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, title: bugAxisTitle('% of sprint points') })
            },
            tooltipCallbacks: {
                afterBody: items => {
                    if (!costPerPoint || !items.length) return '';
                    const s = series[items[0].dataIndex];
                    return `Est. cost: ${formatBugNumber(s.bugPoints * costPerPoint, 0)}`;
                }
            }
        })
    });

    // 3. Carry-over
    renderBugChart('carryover', 'bugsCarryoverChart', {
        type: 'bar',
        data: {
            labels,
            datasets: [
                { label: '1 sprint (new)', data: series.map(s => s.buckets[0]), backgroundColor: bugColors.n1 + 'cc', borderColor: bugColors.n1, borderWidth: 1.2, stack: 'c' },
                { label: '2 sprints', data: series.map(s => s.buckets[1]), backgroundColor: bugColors.n2 + 'cc', borderColor: bugColors.n2, borderWidth: 1.2, stack: 'c' },
                { label: '3+ sprints', data: series.map(s => s.buckets[2]), backgroundColor: bugColors.n3 + 'cc', borderColor: bugColors.n3, borderWidth: 1.2, stack: 'c' }
            ]
        },
        options: bugChartOptions({ scales: { y: bugAxis({ stacked: true, beginAtZero: true, title: bugAxisTitle('Bugs') }) } })
    });

    // 4-6. Current sprint breakdowns
    const byMember = Array.from(countBy(current.bugs, b => [b.assignee]).entries())
        .sort((a, b) => (b[1].open + b[1].closed) - (a[1].open + a[1].closed));
    renderBugBreakdownChart('byMember', 'bugsByMemberChart', byMember);

    const byLabel = Array.from(countBy(current.bugs, b => (b.labels.length ? b.labels : ['(no label)'])).entries())
        .sort((a, b) => (b[1].open + b[1].closed) - (a[1].open + a[1].closed))
        .slice(0, 8);
    renderBugBreakdownChart('byLabel', 'bugsByLabelChart', byLabel, { horizontal: true });

    const priorityMap = countBy(current.bugs, b => [b.priority]);
    const byPriority = bugPriorityOrder.filter(p => priorityMap.has(p)).map(p => [p, priorityMap.get(p)])
        .concat(Array.from(priorityMap.entries()).filter(([p]) => !bugPriorityOrder.includes(p)));
    renderBugBreakdownChart('byPriority', 'bugsByPriorityChart', byPriority);
}

// ===== Blockers tab =====
let blockersState = null;
let blockersRequestId = 0;

function summarizeBlockers(analysis) {
    const list = analysis?.blockers || [];
    const ages = list.map(b => b.ageDays).filter(a => a != null);
    return {
        total: list.length,
        issues: analysis?.issues || 0,
        points: list.reduce((sum, b) => sum + b.points, 0),
        unestimated: list.filter(b => !b.estimated).length,
        highPriority: list.filter(b => b.priority === 'Highest' || b.priority === 'High').length,
        unassigned: list.filter(b => b.assignee === 'Unassigned').length,
        carried: list.filter(b => b.sprintsLived > 1).length,
        buckets: [
            list.filter(b => b.sprintsLived === 1).length,
            list.filter(b => b.sprintsLived === 2).length,
            list.filter(b => b.sprintsLived >= 3).length
        ],
        avgAge: ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : 0,
        oldestAge: ages.length ? Math.max(...ages) : 0
    };
}

function renderBlockerKpis(current, stale = 0) {
    const container = document.querySelector('[data-blocker-kpis]');
    if (!container) return;
    if (!current) {
        container.innerHTML = '';
        return;
    }
    const tiles = [
        { label: 'Blocked issues', value: current.total, note: stale ? `${stale} not in the latest export` : 'latest status of each issue', alert: current.total > 0,
            what: 'Number of issues whose most recent status, looking at every sprint export, is Blocked. Any issue type counts, not only bugs.',
            goal: 'Know how much work is stuck right now. Issues marked with a warning sign in the table are missing from the latest export, so their status may have changed.' },
        { label: 'Blocked SP', value: formatBugNumber(current.points, 1), note: current.unestimated ? `${current.unestimated} unestimated` : 'all estimated', alert: current.points > 0,
            what: 'Sum of the story points of the blocked issues. Issues without an estimate count as 0.',
            goal: 'Measure how much planned capacity is frozen. If many issues are unestimated, the real impact is larger than this number.' },
        { label: 'High / Highest', value: current.highPriority, note: 'priority blocked issues', alert: current.highPriority > 0,
            what: 'Blocked issues whose Jira priority is Highest or High.',
            goal: 'Find the blockers that hurt the most; they should be the first ones to be escalated or unblocked.' },
        { label: 'Lived 3+ sprints', value: current.buckets[2], note: `${current.carried} in more than 1 sprint`, alert: current.buckets[2] > 0,
            what: 'Blocked issues that have appeared in three or more sprints. The note shows how many appeared in more than one.',
            goal: 'Spot blockages that keep being carried from sprint to sprint without a solution.' },
        { label: 'Avg age', value: `${formatBugNumber(current.avgAge, 0)}d`, note: current.total ? `oldest ${current.oldestAge}d` : 'no blocked issues',
            what: 'Average days since the blocked issues were created in Jira, and the age of the oldest one. It counts from creation, not from the moment the issue became Blocked, which Jira does not export.',
            goal: 'See how long this work has been around. A high average means old items are waiting; sort the table by Age to find them.' },
        { label: 'Unassigned', value: current.unassigned, note: 'blocked with no owner', alert: current.unassigned > 0,
            what: 'Blocked issues that have no assignee in Jira.',
            goal: 'A blocked issue with no owner has nobody pushing to unblock it. Assign each one to someone.' }
    ];
    container.innerHTML = tiles.map((t, i) => `
        <div class="bug-kpi${t.alert ? ' bug-kpi--alert' : ''}">
            <div class="bug-kpi__label">${escHtml(t.label)}
                <span class="info-tip">
                    <button type="button" class="info-tip__btn" aria-label="About this number: ${escHtml(t.label)}" aria-expanded="false" aria-describedby="info-blk-kpi-${i}" data-info-tip>i</button>
                    <span class="info-tip__panel" role="tooltip" id="info-blk-kpi-${i}"><strong>What it shows</strong>${escHtml(t.what)}<strong>Goal</strong>${escHtml(t.goal)}</span>
                </span>
            </div>
            <div class="bug-kpi__value">${escHtml(String(t.value))}</div>
            <div class="bug-kpi__note">${escHtml(t.note)}</div>
        </div>`).join('');
}

function renderBlockerTable(blockers = []) {
    const table = document.getElementById('blockers-table');
    if (!table) return;
    if (!blockers.length) {
        table.innerHTML = '<tbody><tr><td>No blocked issues.</td></tr></tbody>';
        return;
    }
    const rank = p => { const i = bugPriorityOrder.indexOf(p); return i < 0 ? bugPriorityOrder.length : i; };
    const sorted = blockers.slice().sort((a, b) => rank(a.priority) - rank(b.priority) || (b.ageDays ?? -1) - (a.ageDays ?? -1));
    const head = ['Key', 'Type', 'Summary', 'Assignee', 'Priority', 'Created', 'Age (d)', 'SP', 'Sprints', 'Last seen'];
    const body = sorted.map(b => `<tr${b.stale ? ' title="Not in the latest export: its status may have changed since"' : ''}>
        <td>${escHtml(b.key)}</td>
        <td>${escHtml(b.type)}</td>
        <td class="bug-summary">${escHtml(b.summary)}</td>
        <td>${escHtml(b.assignee)}</td>
        <td>${escHtml(b.priority)}</td>
        <td>${escHtml(b.created || '—')}</td>
        <td>${b.ageDays == null ? '—' : b.ageDays}</td>
        <td>${b.estimated ? formatBugNumber(b.points, 1) : '—'}</td>
        <td>${b.sprintsLived}</td>
        <td>${escHtml(b.lastSprint || '')}${b.stale ? ' ⚠' : ''}</td>
    </tr>`).join('');
    table.innerHTML = `<thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body}</tbody>`;
}

async function loadBlockerNotes() {
    try {
        const response = await fetch('./data/blockers-summary.json');
        if (!response.ok) return [];
        const data = await response.json();
        return Array.isArray(data?.themes) ? data.themes : [];
    } catch (error) {
        console.warn('Unable to load blockers-summary.json:', error);
        return [];
    }
}

// Top of the Blockers tab: what each blocked issue is about, grouped by theme.
function renderBlockerSummary(current, themes = [], newestSprint = '') {
    const el = document.querySelector('[data-blocker-summary]');
    if (!el) return;
    const list = current?.blockers || [];
    if (!list.length) {
        el.innerHTML = '';
        return;
    }
    const byKey = new Map(list.map(b => [b.key, b]));
    const used = new Set();
    const groups = themes.map(theme => ({
        name: theme.name,
        items: Object.entries(theme.issues || {})
            .filter(([key]) => byKey.has(key))
            .map(([key, text]) => ({ b: byKey.get(key), text }))
    })).filter(g => g.items.length);
    groups.forEach(g => g.items.forEach(i => used.add(i.b.key)));

    // Blocked issues with no sentence yet: show their Jira title.
    const rest = list.filter(b => !used.has(b.key)).map(b => ({ b, text: b.summary }));
    if (rest.length) {
        const other = groups.find(g => g.name === 'Other');
        if (other) other.items.push(...rest);
        else groups.push({ name: 'Other', items: rest });
    }

    el.innerHTML = groups.map(g => `
        <div class="blocker-group">
            <div class="blocker-group__title">${escHtml(g.name)} <span>${g.items.length}</span></div>
            <ul>${g.items.map(({ b, text }) => `
                <li><strong>${escHtml(b.key)}</strong> ${escHtml(text)}
                    <span class="blocker-owner">${escHtml(b.assignee)}${b.stale ? ` · last seen in ${escHtml(b.lastSprint)} ⚠` : ''}</span></li>`).join('')}
            </ul>
        </div>`).join('');
}

function renderBlockersFromState() {
    if (!blockersState) return;
    const { current, themes, newestSprint } = blockersState;
    renderBlockerSummary(current, themes, newestSprint);
    renderBlockerKpis(current.summary, current.blockers.filter(b => b.stale).length);
    renderBlockerTable(current.blockers);
}

async function loadBlockersSection(sprintMeta = [], teamMembers = []) {
    const section = document.getElementById('blockers-section');
    if (!section) return;
    const messageEl = section.querySelector('[data-blockers-message]');
    const subtitleEl = section.querySelector('[data-blockers-subtitle]');
    const requestId = ++blockersRequestId;
    const setMessage = text => {
        if (!messageEl) return;
        messageEl.style.display = text ? 'block' : 'none';
        messageEl.textContent = text || '';
    };
    const clearAll = text => {
        blockersState = null;
        renderBlockerKpis(null);
        renderBlockerTable([]);
        renderBlockerSummary(null);
        setMessage(text);
    };

    if (hasNoSelectedMembers(teamMembers)) return clearAll('No members selected.');
    const entries = sprintMeta.filter(e => e?.csvFile);
    if (!entries.length) return clearAll('No CSV exports configured.');

    setMessage('Loading blockers...');
    const filterActive = teamMembers.length < getActiveMembers(teamCache).length;
    const selectedNames = filterActive ? new Set(teamMembers.map(m => m?.name).filter(Boolean)) : null;

    const results = await Promise.all(entries.map(async entry => {
        try {
            const rows = await loadCsvRows(`./data/${entry.csvFile}`);
            const analysis = analyzeBugsFromRows(rows, selectedNames);
            return analysis ? { name: String(entry.name || '').trim(), analysis } : null;
        } catch (error) {
            console.warn('Unable to load CSV for blockers:', entry.csvFile, error);
            return null;
        }
    }));
    if (requestId !== blockersRequestId) return;

    const valid = results.filter(Boolean);
    if (!valid.length) return clearAll('Unable to read blockers from the sprint CSVs.');

    // Sprints are ordered oldest -> newest: the last export that mentions an issue holds its current status.
    const latestStatus = new Map();
    const lastBlockedRow = new Map();
    valid.forEach(result => {
        result.analysis.statusByKey.forEach((status, key) => latestStatus.set(key, { status, sprint: result.name }));
        result.analysis.blockers.forEach(b => lastBlockedRow.set(b.key, { ...b, lastSprint: result.name }));
    });
    const newestSprint = valid[valid.length - 1].name;
    const blockers = [];
    latestStatus.forEach((info, key) => {
        if (!normalizeStatusKey(info.status).includes('block')) return;
        const row = lastBlockedRow.get(key);
        if (row) blockers.push({ ...row, stale: row.lastSprint !== newestSprint });
    });

    const summary = summarizeBlockers({ blockers, issues: latestStatus.size });
    blockersState = { newestSprint, themes: await loadBlockerNotes(), current: { summary, blockers } };
    if (requestId !== blockersRequestId) return;
    if (subtitleEl) {
        subtitleEl.textContent = `Issues whose latest status is Blocked, across all sprints. Not tied to the sprint selector. Latest export: ${newestSprint}.`;
    }
    setMessage(blockers.length ? '' : 'No blocked issues.');
    renderBlockersFromState();
}

async function loadBugsSection(sprintMeta = [], idx = 0, teamMembers = []) {
    const section = document.getElementById('bugs-section');
    if (!section) return;
    const messageEl = section.querySelector('[data-bugs-message]');
    const subtitleEl = section.querySelector('[data-bugs-subtitle]');
    const requestId = ++bugsRequestId;
    const setMessage = text => {
        if (!messageEl) return;
        messageEl.style.display = text ? 'block' : 'none';
        messageEl.textContent = text || '';
    };
    const clearAll = text => {
        bugsState = null;
        renderStoryPointKpis(null);
        renderBugKpis(null, 0);
        renderBugOpenTable([]);
        Object.keys(bugCharts).forEach(k => { bugCharts[k].destroy(); delete bugCharts[k]; });
        setMessage(text);
    };

    const currentMeta = sprintMeta[idx];
    if (!currentMeta?.csvFile) return clearAll('No CSV export configured for this sprint.');
    if (hasNoSelectedMembers(teamMembers)) return clearAll('No members selected.');

    setMessage('Loading bugs...');
    // Only filter by member when the filter is narrower than "all active members".
    const filterActive = teamMembers.length < getActiveMembers(teamCache).length;
    const selectedNames = filterActive ? new Set(teamMembers.map(m => m?.name).filter(Boolean)) : null;

    const windowEntries = sprintMeta.slice(0, idx + 1).filter(e => e?.csvFile).slice(-BUGS_SPRINT_WINDOW);
    const results = await Promise.all(windowEntries.map(async entry => {
        try {
            const rows = await loadCsvRows(`./data/${entry.csvFile}`);
            const analysis = analyzeBugsFromRows(rows, selectedNames);
            return analysis ? { name: String(entry.name || '').trim(), analysis } : null;
        } catch (error) {
            console.warn('Unable to load CSV for bugs:', entry.csvFile, error);
            return null;
        }
    }));
    if (requestId !== bugsRequestId) return;

    const valid = results.filter(Boolean);
    const currentResult = valid.find(r => r.name === String(currentMeta.name || '').trim());
    if (!currentResult) return clearAll('Unable to read bugs from this sprint CSV.');

    const series = valid.map(r => ({ name: r.name, ...summarizeBugs(r.analysis) }));
    const currentSummary = summarizeBugs(currentResult.analysis);
    bugsState = { series, current: { summary: currentSummary, bugs: currentResult.analysis.bugs } };

    // Story Points tab summary strip (same CSV data, previous sprints give the velocity baseline).
    const currentPos = valid.indexOf(currentResult);
    const previousDone = valid.slice(Math.max(0, currentPos - 5), currentPos)
        .map(r => summarizeSprintPoints(r.analysis).donePoints);
    renderStoryPointKpis(summarizeSprintPoints(currentResult.analysis), previousDone, currentMeta.period);

    if (subtitleEl) {
        subtitleEl.textContent = `${currentResult.name} · quality and cost of bugs. Closed = Done + Ready for Deployment.`;
    }
    setMessage(currentSummary.total ? '' : 'No bugs in this sprint.');
    renderBugsFromState();
}

function initBugCostInput() {
    const input = document.getElementById('bugCostPerPoint');
    if (!input || input.dataset.bound) return;
    try {
        const saved = localStorage.getItem(bugCostStorageKey);
        if (saved) input.value = saved;
    } catch (error) { /* storage unavailable */ }
    input.addEventListener('input', () => {
        try { localStorage.setItem(bugCostStorageKey, input.value); } catch (error) { /* ignore */ }
        renderBugsFromState();
    });
    input.dataset.bound = 'true';
}

function updateMetricsForSprint(sprint) {
    const completedEl = document.querySelector('[data-metric="completed"]');
    const updatedEl = document.querySelector('[data-metric="updated"]');
    if (!completedEl || !updatedEl || !sprint) return;

    let latestDate = null;
    getActiveMembers(sprint.members).forEach(member => {
        (member.statuses || []).forEach(entry => {
            if (!entry.date) return;
            if (!latestDate || entry.date > latestDate) {
                latestDate = entry.date;
            }
        });
    });

    let doneTotal = 0;
    let allTotal = 0;

    if (latestDate) {
        getActiveMembers(sprint.members).forEach(member => {
            const entry = (member.statuses || []).find(s => s.date === latestDate);
            if (!entry) return;
            Object.keys(entry).forEach(key => {
                if (key === 'date') return;
                const val = Number(entry[key]) || 0;
                allTotal += val;
                if (key === 'Done') doneTotal += val;
            });
        });
    }

    completedEl.textContent = doneTotal || '0';
    updatedEl.textContent = allTotal || '0';
}

function aggregateSprintData(sprint) {
    if (!sprint) return null;
    const dateMap = new Map();
    const seenStates = new Set();

    getActiveMembers(sprint.members).forEach(member => {
        (member.statuses || []).forEach(entry => {
            const day = entry.date;
            if (!day) return;
            if (!dateMap.has(day)) dateMap.set(day, {});
            const acc = dateMap.get(day);
            Object.keys(entry).forEach(key => {
                if (key === 'date') return;
                const value = Number(entry[key]) || 0;
                acc[key] = (acc[key] || 0) + value;
                seenStates.add(key);
            });
        });
    });

    const labels = Array.from(dateMap.keys()).sort((a, b) => new Date(a) - new Date(b));
    const states = statusOrder.filter(s => seenStates.has(s)).concat(
        Array.from(seenStates).filter(s => !statusOrder.includes(s))
    );

    const datasets = states.map(state => {
        const color = statusColorMap[state] || '#6ec5ff';
        const data = labels.map(day => dateMap.get(day)?.[state] || 0);
        return {
            label: state,
            data,
            borderColor: color,
            backgroundColor: color + 'cc',
            borderWidth: 1.2,
            barPercentage: 0.7,
            categoryPercentage: 0.7,
            stack: 'status'
        };
    });

    return { labels, datasets };
}

const SPRINT_TREND_VISIBLE_BARS = 6;

function updateSprintTrendScrollButtons() {
    const track = document.getElementById('sprintTrendScrollTrack');
    const prevBtn = document.getElementById('sprintTrendScrollPrev');
    const nextBtn = document.getElementById('sprintTrendScrollNext');
    if (!track || !prevBtn || !nextBtn) return;
    prevBtn.disabled = track.scrollLeft <= 4;
    nextBtn.disabled = track.scrollLeft >= track.scrollWidth - track.clientWidth - 4;
}

const SPRINT_TREND_AVERAGE_SPRINTS = 10;
const SPRINT_TREND_AVERAGE_MEMBERS = 7;

function formatSprintAverage(value) {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function getRecentSprintTotals(chart) {
    const labels = chart.data.labels || [];
    const memberCounts = chart.data.memberCounts || [];
    const recent = labels
        .map((label, idx) => ({
            label,
            members: memberCounts[idx],
            total: chart.data.datasets.reduce((sum, dataset, datasetIndex) => {
                if (chart.getDatasetMeta(datasetIndex)?.hidden) return sum;
                return sum + (Number(dataset.data?.[idx]) || 0);
            }, 0)
        }))
        .slice(-SPRINT_TREND_AVERAGE_SPRINTS);
    const counted = recent.filter(item => item.members === SPRINT_TREND_AVERAGE_MEMBERS);
    return {
        recent,
        counted,
        average: getNonZeroAverage(counted.map(item => item.total))
    };
}

const sprintAverageLinePlugin = {
    id: 'sprintAverageLinePlugin',
    afterDatasetsDraw(chart) {
        const { ctx, chartArea, scales } = chart;
        const yScale = scales?.y;
        if (!chartArea || !yScale) return;

        const { average } = getRecentSprintTotals(chart);
        if (!average) return;

        const y = yScale.getPixelForValue(average);
        const color = '#c9a85c';
        const text = `Avg ${SPRINT_TREND_AVERAGE_MEMBERS} members: ${formatSprintAverage(average)} SP`;

        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(chartArea.left, y);
        ctx.lineTo(chartArea.right, y);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.font = 'bold 11px Roboto Condensed';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = color;
        ctx.fillText(text, chartArea.right - 4, y - 4);
        ctx.restore();
    }
};

function renderTrendChart(canvas, labels, datasets, memberCounts = []) {
    if (!canvas) return;
    if (sprintTrendChart) {
        sprintTrendChart.destroy();
    }

    const scrollTrack = document.getElementById('sprintTrendScrollTrack');
    const scrollInner = document.getElementById('sprintTrendScrollInner');
    const prevBtn = document.getElementById('sprintTrendScrollPrev');
    const nextBtn = document.getElementById('sprintTrendScrollNext');

    if (scrollInner) {
        const widthPercent = labels.length > SPRINT_TREND_VISIBLE_BARS
            ? (labels.length / SPRINT_TREND_VISIBLE_BARS) * 100
            : 100;
        scrollInner.style.width = `${widthPercent}%`;
    }

    sprintTrendChart = new Chart(canvas, {
        type: 'bar',
        data: { labels, datasets, memberCounts },
        plugins: [sprintAverageLinePlugin],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: {
                padding: { top: 26 }
            },
            plugins: {
                legend: {
                    labels: {
                        color: '#d7d7d7',
                        font: {
                            family: 'Roboto Condensed',
                            size: 12,
                            weight: 'bold'
                        }
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    footerColor: '#c9a85c',
                    footerFont: {
                        family: 'Roboto Condensed',
                        size: 11,
                        weight: 'bold'
                    },
                    footerMarginTop: 8,
                    callbacks: {
                        label: context => `${context.dataset.label}: ${context.parsed.y}`,
                        footer: items => {
                            const chart = items?.[0]?.chart;
                            if (!chart) return [];
                            const { recent, counted, average } = getRecentSprintTotals(chart);
                            if (!recent.length) return [];
                            return [
                                `Last ${recent.length} sprints (total SP):`,
                                ...recent.map(item => Number.isFinite(item.members)
                                    ? `${item.label}: ${item.total} (${item.members})`
                                    : `${item.label}: ${item.total}`),
                                `Average (${counted.length} sprints with ${SPRINT_TREND_AVERAGE_MEMBERS} members): ${formatSprintAverage(average)} SP`
                            ];
                        }
                    }
                }
            },
            scales: {
                x: {
                    stacked: true,
                    ticks: {
                        color: '#9e9e9e',
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    stacked: true,
                    beginAtZero: true,
                    ticks: {
                        color: '#9e9e9e',
                        stepSize: 2,
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });

    if (scrollTrack) {
        requestAnimationFrame(() => {
            scrollTrack.scrollLeft = scrollTrack.scrollWidth;
            updateSprintTrendScrollButtons();
        });

        if (!scrollTrack.dataset.scrollBound) {
            scrollTrack.dataset.scrollBound = '1';
            scrollTrack.addEventListener('scroll', updateSprintTrendScrollButtons);
            prevBtn?.addEventListener('click', () => {
                scrollTrack.scrollBy({ left: -scrollTrack.clientWidth, behavior: 'smooth' });
            });
            nextBtn?.addEventListener('click', () => {
                scrollTrack.scrollBy({ left: scrollTrack.clientWidth, behavior: 'smooth' });
            });
            window.addEventListener('resize', updateSprintTrendScrollButtons);
        }
    }
}

function findSprintByNumber(sprints = [], number = 0) {
    const regex = new RegExp(`\\bSprint\\s*${number}\\b`, 'i');
    return (sprints || []).find(entry => regex.test(entry?.name || '')) || null;
}

function getSprintNumber(entry = {}) {
    const match = String(entry?.name || '').match(/\bSprint\s*(\d+)\b/i);
    return match ? Number(match[1]) : null;
}

function getStoryPointSizeLabel(rawValue = '') {
    const numericValue = Number(String(rawValue || '').replace(',', '.'));
    if (!Number.isFinite(numericValue)) return null;
    return storyPointSizeMap.get(numericValue) || null;
}

function buildSprintMemberSizeDatasetsFromCsvRows(rows = [], teamMembers = []) {
    if (!rows.length) return { labels: [], datasets: [], reason: 'empty' };
    if (hasNoSelectedMembers(teamMembers)) return { labels: [], datasets: [], reason: 'no-data' };

    const header = rows[0].map(cell => String(cell || '').trim());
    const assigneeIndex = getAssigneeIndex(header);
    const pointsIndex = getStoryPointIndex(header);

    if (assigneeIndex < 0 || pointsIndex < 0) {
        return { labels: [], datasets: [], reason: 'missing-columns' };
    }

    const dataRows = rows.slice(1);
    const csvAssignees = Array.from(new Set(
        dataRows
            .map(row => String(row[assigneeIndex] || '').trim())
            .filter(Boolean)
    ));
    const aliasMap = buildAssigneeAliasMap(teamMembers, csvAssignees);
    const activeMembers = getActiveMembers(teamMembers);
    const activeNames = activeMembers.map(member => member?.name).filter(Boolean);
    const activeNameSet = new Set(activeNames);

    const countsByMember = new Map();

    dataRows.forEach(row => {
        const rawAssignee = String(row[assigneeIndex] || '').trim();
        if (!rawAssignee) return;
        const canonical = aliasMap.get(rawAssignee) || rawAssignee;
        if (activeNameSet.size && !activeNameSet.has(canonical)) return;

        const sizeLabel = getStoryPointSizeLabel(row[pointsIndex]);
        if (!sizeLabel) return;

        const counts = countsByMember.get(canonical) || new Map();
        counts.set(sizeLabel, (counts.get(sizeLabel) || 0) + 1);
        countsByMember.set(canonical, counts);
        totalsByMember.set(canonical, (totalsByMember.get(canonical) || 0) + 1);
    });

    const labels = ['Sprint 3'];
    const baseMembers = activeNames.length ? activeNames : Array.from(countsByMember.keys());
    const members = baseMembers.filter(name => (totalsByMember.get(name) || 0) > 0);
    if (!members.length && baseMembers.length) {
        members.push(...baseMembers);
    }
    const datasets = [];

    storyPointSizeOrder.forEach((size, sizeIndex) => {
        const color = storyPointSizeColorMap[size] || '#6ec5ff';
        members.forEach(member => {
            const counts = countsByMember.get(member) || new Map();
            const value = counts.get(size) || 0;
            datasets.push({
                label: size,
                legendKey: size,
                member,
                data: [value],
                borderColor: color,
                backgroundColor: color + 'cc',
                borderWidth: 1.2,
                barPercentage: 0.7,
                categoryPercentage: 0.7,
                stack: member,
                order: sizeIndex
            });
        });
    });

    return { labels, datasets, reason: datasets.length ? '' : 'no-data' };
}

function renderSprint3SummaryChart(canvas, labels, datasets) {
    if (!canvas) return;
    if (sprint3SummaryChart) {
        sprint3SummaryChart.destroy();
    }

    sprint3SummaryChart = new Chart(canvas, {
        type: 'bar',
        data: { labels, datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: {
                padding: { top: 16 }
            },
            plugins: {
                legend: {
                    labels: {
                        color: '#d7d7d7',
                        font: {
                            family: 'Roboto Condensed',
                            size: 12,
                            weight: 'bold'
                        },
                        generateLabels: chart => {
                            const defaults = Chart.defaults.plugins.legend.labels.generateLabels(chart);
                            const seen = new Set();
                            return defaults.filter(item => {
                                const ds = chart.data.datasets?.[item.datasetIndex] || {};
                                const key = ds.legendKey || ds.label || item.text;
                                if (seen.has(key)) return false;
                                item.text = key;
                                seen.add(key);
                                return true;
                            });
                        }
                    },
                    onClick: (event, legendItem, legend) => {
                        const chart = legend.chart;
                        const key = legendItem.text;
                        chart.data.datasets.forEach((ds, idx) => {
                            if ((ds.legendKey || ds.label) !== key) return;
                            const meta = chart.getDatasetMeta(idx);
                            meta.hidden = meta.hidden === null ? !chart.isDatasetVisible(idx) : null;
                        });
                        chart.update();
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    callbacks: {
                        label: context => {
                            const member = context.dataset.member || 'Member';
                            return `${member} · ${context.dataset.label}: ${context.parsed.y}`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    stacked: true,
                    ticks: {
                        color: '#9e9e9e',
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    stacked: true,
                    beginAtZero: true,
                    ticks: {
                        color: '#9e9e9e',
                        stepSize: 2,
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });
}

async function loadSprint3SummaryChart(sprintMeta = [], teamMembers = []) {
    const messageEl = document.querySelector('[data-sprint3-message]');
    const canvas = document.getElementById('sprint3MemberStackedChart');
    if (!canvas) return;

    if (messageEl) {
        messageEl.textContent = 'Loading summary...';
        messageEl.style.display = 'block';
    }

    const sprint3Meta = findSprintByNumber(sprintMeta, 3);
    if (!sprint3Meta?.csvFile) {
        if (messageEl) {
            messageEl.textContent = 'Sprint 3 CSV not found in sprints.json.';
            messageEl.style.display = 'block';
        }
        return;
    }

    try {
        //const rawFile = String(sprint3Meta.csvFile || '').trim().replace(/^\\.?\\/?data\\//, '');
        const rawFile = String(sprint3Meta.csvFile || '').trim().replace(/^\.?\/?data\//, '');

        const csvPath = `./data/${rawFile}`;
        const rows = await loadCsvRows(csvPath);
        const { labels, datasets, reason } = buildSprintMemberSizeDatasetsFromCsvRows(rows, teamMembers);
        if (!labels.length || !datasets.length) {
            if (messageEl) {
                messageEl.textContent = reason === 'missing-columns'
                    ? 'Story point estimate column not found in the CSV.'
                    : 'Sprint 3 has no data to chart.';
                messageEl.style.display = 'block';
            }
            return;
        }

        if (messageEl) {
            messageEl.textContent = '';
            messageEl.style.display = 'none';
        }
        renderSprint3SummaryChart(canvas, labels, datasets);
    } catch (error) {
        if (messageEl) {
            messageEl.textContent = 'Unable to load the Sprint 3 CSV.';
            messageEl.style.display = 'block';
        }
    }
}

function getLatestStatusEntry(member = {}) {
    let latest = null;
    (member?.statuses || []).forEach(entry => {
        if (!entry.date) return;
        if (!latest || entry.date > latest.date) {
            latest = entry;
        }
    });
    return latest;
}

function formatVelocityValue(value) {
    const num = Number(value) || 0;
    return Number.isInteger(num) ? String(num) : num.toFixed(1);
}

function getSprintDayCount(sprint) {
    const days = new Set();
    getActiveMembers(sprint?.members).forEach(member => {
        (member.statuses || []).forEach(entry => {
            if (entry?.date) days.add(entry.date);
        });
    });
    return days.size;
}

async function updateMemberVelocityForSprint(sprint, metaEntry, teamMembers = []) {
    const velocityNodes = document.querySelectorAll('[data-member-velocity]');
    const velocityLabelNodes = document.querySelectorAll('[data-member-velocity-label]');
    if (!velocityNodes.length && !velocityLabelNodes.length) return;

    const requestId = ++memberVelocityRequestId;
    let sprintDays = getSprintDayCount(sprint);
    const setVelocityLabel = (days) => {
        velocityLabelNodes.forEach(node => {
            node.textContent = `Sprint Vel. ( ${days} Days )`;
        });
    };
    setVelocityLabel(sprintDays);

    const fallbackDoneByName = new Map();
    getActiveMembers(sprint?.members).forEach(member => {
        const latestEntry = getLatestStatusEntry(member);
        const done = Number(latestEntry?.['Done']) || 0;
        fallbackDoneByName.set(member.name, done);
    });

    let doneByName = fallbackDoneByName;
    if (metaEntry?.csvFile) {
        try {
            const csvPath = `./data/${metaEntry.csvFile}`;
            const normalizedRows = await loadCsvRows(csvPath);
            if (requestId !== memberVelocityRequestId) return;
            const csvTotals = buildMemberDoneTotalsFromCsvRows(normalizedRows, teamMembers);
            if (csvTotals) doneByName = csvTotals;
            const csvDays = getSprintDayCountFromCsvRows(normalizedRows);
            if (csvDays > 0) {
                sprintDays = csvDays;
                setVelocityLabel(sprintDays);
            }
        } catch (error) {
            console.warn('Error loading CSV velocity:', error);
        }
    }

    if (requestId !== memberVelocityRequestId) return;
    velocityNodes.forEach(node => {
        const name = node.getAttribute('data-member-velocity') || '';
        const done = doneByName.get(name) || 0;
        node.textContent = formatVelocityValue(done);
    });
}

async function updateHighestMemberVelocity(sprintMeta = [], teamMembers = []) {
    const highestNodes = document.querySelectorAll('[data-member-highest-velocity]');
    const averageNodes = document.querySelectorAll('[data-member-average-velocity]');
    if ((!highestNodes.length && !averageNodes.length) || !Array.isArray(sprintMeta) || !sprintMeta.length) return;

    const highestByName = new Map();
    const averageStatsByName = new Map();
    await Promise.all(sprintMeta.map(async entry => {
        if (!entry?.csvFile) return;

        try {
            const rows = await loadCsvRows(`./data/${entry.csvFile}`);
            const totals = buildMemberDoneTotalsFromCsvRows(rows, teamMembers);
            if (!totals) return;
            const sprintNumber = getSprintNumber(entry);

            totals.forEach((value, name) => {
                const currentHighest = highestByName.get(name) || 0;
                if (value > currentHighest) highestByName.set(name, value);

                if (sprintNumber != null && sprintNumber >= 5 && value >= 10) {
                    const currentStats = averageStatsByName.get(name) || { total: 0, count: 0 };
                    currentStats.total += value;
                    currentStats.count += 1;
                    averageStatsByName.set(name, currentStats);
                }
            });
        } catch (error) {
            console.warn('Error loading CSV velocity stats:', entry.csvFile, error);
        }
    }));

    highestNodes.forEach(node => {
        const name = node.getAttribute('data-member-highest-velocity') || '';
        node.textContent = formatVelocityValue(highestByName.get(name) || 0);
    });

    averageNodes.forEach(node => {
        const name = node.getAttribute('data-member-average-velocity') || '';
        const stats = averageStatsByName.get(name);
        const average = stats?.count ? stats.total / stats.count : 0;
        node.textContent = formatVelocityValue(average);
    });
}

function aggregateStatusBySprint(sprints = [], teamMembers = teamCache) {
    const labels = [];
    const countsBySprint = [];
    const seenStates = new Set();

    sprints.forEach(sprint => {
        labels.push(sprint?.name || 'Sprint');
        const { counts } = computeSprintStatusCounts(sprint, teamMembers);
        countsBySprint.push(counts);
        Object.keys(counts).forEach(key => seenStates.add(key));
    });

    const states = statusOrder.filter(s => seenStates.has(s)).concat(
        Array.from(seenStates).filter(s => !statusOrder.includes(s))
    );

    const datasets = states.map(state => {
        const color = statusColorMap[state] || '#6ec5ff';
        const data = countsBySprint.map(counts => counts[state] || 0);
        return {
            label: state,
            data,
            borderColor: color,
            backgroundColor: color + 'cc',
            borderWidth: 1.2,
            barPercentage: 0.7,
            categoryPercentage: 0.7,
            stack: 'status-summary'
        };
    });

    return { labels, datasets };
}

function buildMemberSummaryDatasets(sprints = [], teamMembers = teamCache) {
    const allNames = new Set();
    const selectedNames = getSelectedMemberNameSet(teamMembers);
    sprints.forEach(sprint => {
        getFilteredSprintMembers(sprint?.members, selectedNames).forEach(member => allNames.add(member.name));
    });

    const nameColorMap = Object.fromEntries((teamCache || []).map(m => [m.name, m.color]));

    return Array.from(allNames).map((name, idx) => {
        const color = nameColorMap[name] || memberPalette[idx % memberPalette.length] || '#c9a85c';
        const data = [];
        const totals = [];

        sprints.forEach(sprint => {
            const member = getFilteredSprintMembers(sprint?.members, selectedNames).find(m => m.name === name);
            const latestEntry = getLatestStatusEntry(member);
            const done = getCompletedStoryPointsFromEntry(latestEntry);
            const total = latestEntry
                ? Object.keys(latestEntry).reduce((sum, key) => {
                    if (key === 'date') return sum;
                    const val = Number(latestEntry[key]) || 0;
                    return sum + val;
                }, 0)
                : 0;

            data.push(done);
            totals.push(total);
        });

        const excludeFromAverage = excludedAverageNames.includes(name);
        const averageDone = excludeFromAverage ? null : getNonZeroAverage(data);
        const averageTotal = excludeFromAverage ? null : getNonZeroAverage(totals);

        return {
            label: name || `Member ${idx + 1}`,
            data,
            totals,
            excludeFromAverage,
            averageDone,
            averageTotal,
            borderColor: color,
            backgroundColor: color + '33',
            borderWidth: 2.2,
            tension: 0.35,
            pointRadius: 5,
            pointBackgroundColor: '#111',
            pointBorderColor: color,
            pointBorderWidth: 2,
            pointHoverRadius: 7,
            fill: false
        };
    });
}

function renderSprintSummaryChart(canvas, labels, datasets) {
    if (!canvas) return;
    if (sprintSummaryChart) {
        sprintSummaryChart.destroy();
    }

    sprintSummaryChart = new Chart(canvas, {
        type: 'bar',
        data: { labels, datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    labels: {
                        color: '#d7d7d7',
                        font: {
                            family: 'Roboto Condensed',
                            size: 12,
                            weight: 'bold'
                        }
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    callbacks: {
                        label: context => `${context.dataset.label}: ${context.parsed.y}`
                    }
                }
            },
            scales: {
                x: {
                    stacked: true,
                    ticks: {
                        color: '#9e9e9e',
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    stacked: true,
                    beginAtZero: true,
                    ticks: {
                        color: '#9e9e9e',
                        stepSize: 2,
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });
}

function renderMemberSummaryChart(canvas, labels, datasets) {
    if (!canvas) return;
    if (memberSummaryChart) {
        memberSummaryChart.destroy();
    }

    memberSummaryChart = new Chart(canvas, {
        type: 'line',
        data: { labels, datasets },
        plugins: [trendDeltaLabelPlugin],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    labels: {
                        color: '#d7d7d7',
                        font: {
                            family: 'Roboto Condensed',
                            size: 12,
                            weight: 'bold'
                        }
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    callbacks: {
                        label: context => {
                            const total = context.dataset.totals?.[context.dataIndex] ?? 0;
                            const avgDone = context.dataset.averageDone;
                            const avgTotal = context.dataset.averageTotal;
                            const { doneAvg, totalAvg } = getSprintAveragesForIndex(context.chart, context.dataIndex);
                            const formatNum = (n) => Number.isInteger(n) ? n : n.toFixed(1);
                            const lines = [
                                `${context.dataset.label}: ${context.parsed.y} of ${total} story points ${completedStoryPointLabel}`
                            ];
                            if (avgDone != null && avgTotal != null) {
                                lines.push(`Average (no zeros): ${formatNum(avgDone)} of ${formatNum(avgTotal)} story points ${completedStoryPointLabel}`);
                            }
                            if (doneAvg != null && totalAvg != null) {
                                lines.push(`Sprint average (no zeros): ${formatNum(doneAvg)} of ${formatNum(totalAvg)} story points ${completedStoryPointLabel}`);
                            }
                            return lines;
                        }
                    }
                }
            },
            scales: {
                x: {
                    ticks: {
                        color: '#9e9e9e',
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    beginAtZero: true,
                    grace: '18%',
                    ticks: {
                        color: '#9e9e9e',
                        stepSize: 2,
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });
}

function renderSprintSummaries(sprints = [], teamMembers = teamCache) {
    if (!Array.isArray(sprints) || !sprints.length) return;
    const statusData = aggregateStatusBySprint(sprints, teamMembers);
    const memberData = buildMemberSummaryDatasets(sprints, teamMembers);
    renderSprintSummaryChart(document.getElementById('sprintSummaryChart'), statusData.labels, statusData.datasets);
    renderMemberSummaryChart(document.getElementById('memberSummaryChart'), statusData.labels, memberData);
}

function computeSprintStatusCounts(sprint, teamMembers = teamCache) {
    if (!sprint) return { counts: {}, total: 0, latestDate: null };

    let latestDate = null;
    const selectedNames = getSelectedMemberNameSet(teamMembers);
    const members = getFilteredSprintMembers(sprint.members, selectedNames);
    members.forEach(member => {
        (member.statuses || []).forEach(entry => {
            if (!entry.date) return;
            if (!latestDate || entry.date > latestDate) {
                latestDate = entry.date;
            }
        });
    });

    const counts = {};
    if (latestDate) {
        members.forEach(member => {
            const entry = (member.statuses || []).find(s => s.date === latestDate);
            if (!entry) return;
            Object.keys(entry).forEach(key => {
                if (key === 'date') return;
                const val = Number(entry[key]) || 0;
                counts[key] = (counts[key] || 0) + val;
            });
        });
    }

    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return { counts, total, latestDate };
}

function computeSprintWorkload(sprint, teamMembers = teamCache) {
    const { latestDate } = computeSprintStatusCounts(sprint, teamMembers);
    const tasksByName = {};
    if (!latestDate) return tasksByName;

    const selectedNames = getSelectedMemberNameSet(teamMembers);
    getFilteredSprintMembers(sprint.members, selectedNames).forEach(member => {
        const entry = (member.statuses || []).find(s => s.date === latestDate);
        if (!entry) return;
        const total = Object.keys(entry).reduce((sum, key) => {
            if (key === 'date') return sum;
            const val = Number(entry[key]) || 0;
            return sum + val;
        }, 0);
        tasksByName[member.name] = total;
    });

    return tasksByName;
}

function updateStatusOverview(sprint, teamMembers = teamCache) {
    if (!statusChartInstance) return;
    const { counts, total } = computeSprintStatusCounts(sprint, teamMembers);
    const order = statusOrder;
    const dataset = statusChartInstance.data.datasets?.[0];
    if (dataset) {
        dataset.data = order.map(key => counts[key] || 0);
    }
    statusChartInstance.update();

    const totalEl = document.querySelector('[data-status-total]');
    if (totalEl) totalEl.textContent = total || 0;

    document.querySelectorAll('[data-status]').forEach(el => {
        const key = el.getAttribute('data-status');
        el.textContent = counts[key] || 0;
    });
}

function updateWorkloadForSprint(sprint, teamMembers = teamCache) {
    if (!teamMembers || !teamMembers.length) {
        renderWorkload([], {});
        return;
    }
    const taskOverride = computeSprintWorkload(sprint, teamMembers);
    renderWorkload(teamMembers, taskOverride);
}

function updateMemberStatusesForSprint(sprint, teamMembers = teamCache) {
    if (!sprint || !teamCache.length) return;

    // Determine latest date per sprint (reusing workload logic)
    const latestByName = {};
    const selectedNames = getSelectedMemberNameSet(teamMembers);
    getFilteredSprintMembers(sprint.members, selectedNames).forEach(member => {
        let latestEntry = null;
        (member.statuses || []).forEach(entry => {
            if (!entry.date) return;
            if (!latestEntry || entry.date > latestEntry.date) {
                latestEntry = entry;
            }
        });
        if (latestEntry) latestByName[member.name] = latestEntry;
    });

    teamCache.forEach(member => {
        const meta = memberStatusCharts.get(member.name);
        if (!meta || !meta.chart) return;

        const entry = latestByName[member.name];
        const countsObj = entry || null;
        const counts = statusOrder.map(key => Number(countsObj?.[key]) || 0);
        const total = counts.reduce((sum, n) => sum + n, 0);

        meta.chart.data.datasets[0].data = counts;
        meta.chart.update();
        if (meta.totalEl) meta.totalEl.textContent = total;

        meta.statusNodes?.forEach(node => {
            const key = node.getAttribute('data-status-key');
            if (key) node.textContent = Number(countsObj?.[key]) || 0;
        });
    });
}

function buildMemberDatasets(sprint, labels) {
    const members = getActiveMembers(sprint?.members);
    const nameColorMap = Object.fromEntries((teamCache || []).map(m => [m.name, m.color]));
    return members.map((member, idx) => {
        const color = nameColorMap[member.name] || member.color || memberPalette[idx % memberPalette.length] || '#c9a85c';
        const lookup = new Map((member.statuses || []).map(entry => [entry.date, entry]));
        const totals = [];
        const data = labels.map(day => {
            const entry = lookup.get(day) || {};
            const done = getCompletedStoryPointsFromEntry(entry);
            const total = Object.keys(entry).reduce((sum, key) => {
                if (key === 'date') return sum;
                const val = Number(entry[key]) || 0;
                return sum + val;
            }, 0);
            totals.push(total);
            return done;
        });

        return {
            label: member.name || `Member ${idx + 1}`,
            data,
            totals,
            borderColor: color,
            backgroundColor: color + '33',
            borderWidth: 2.2,
            tension: 0.35,
            pointRadius: 5,
            pointBackgroundColor: '#111',
            pointBorderColor: color,
            pointBorderWidth: 2,
            pointHoverRadius: 7,
            fill: false
        };
    });
}

function renderMemberChart(canvas, labels, datasets) {
    if (!canvas) return;
    if (sprintMemberChart) {
        sprintMemberChart.destroy();
    }
    const chartDatasets = datasets;

    sprintMemberChart = new Chart(canvas, {
        type: 'line',
        data: { labels, datasets: chartDatasets },
        plugins: [trendDeltaLabelPlugin],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: {
                padding: { top: 26 }
            },
            plugins: {
                trendDeltaLabelPlugin: {
                    showLastPointValue: true
                },
                legend: {
                    labels: {
                        color: '#d7d7d7',
                        font: {
                            family: 'Roboto Condensed',
                            size: 12,
                            weight: 'bold'
                        }
                    }
                },
                tooltip: {
                    backgroundColor: 'rgba(26, 26, 26, 0.95)',
                    borderColor: '#c9a85c',
                    borderWidth: 1,
                    titleColor: '#c9a85c',
                    bodyColor: '#ffffff',
                    callbacks: {
                        label: context => {
                            const total = context.dataset.totals?.[context.dataIndex] ?? 0;
                            return `${context.dataset.label}: ${context.parsed.y} of ${total} story points ${completedStoryPointLabel}`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    ticks: {
                        color: '#9e9e9e',
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                },
                y: {
                    beginAtZero: true,
                    grace: '18%',
                    ticks: {
                        color: '#9e9e9e',
                        stepSize: 2,
                        font: {
                            family: 'Roboto Condensed',
                            size: 11,
                            weight: 'bold'
                        }
                    },
                    grid: { color: 'rgba(255,255,255,0.08)' }
                }
            }
        }
    });
}


// Custom badge tooltip: one floating element positioned next to the hovered/focused badge,
// so it is never clipped by the cards. Also opens on tap for touch devices.
(function initBadgeTooltip() {
    let tip = null;
    let activeBadge = null;

    const getTip = () => {
        if (tip) return tip;
        tip = document.createElement('div');
        tip.className = 'badge-tooltip';
        tip.setAttribute('role', 'tooltip');
        tip.innerHTML = '<div class="badge-tooltip__name"></div><div class="badge-tooltip__text"></div>';
        document.body.appendChild(tip);
        return tip;
    };

    const place = badge => {
        const el = getTip();
        const rect = badge.getBoundingClientRect();
        const gap = 10;
        const margin = 8;
        const tipRect = el.getBoundingClientRect();
        let left = rect.left + rect.width / 2 - tipRect.width / 2;
        left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));
        let top = rect.top - tipRect.height - gap;
        let below = false;
        if (top < margin) {
            top = rect.bottom + gap;
            below = true;
        }
        const arrowX = Math.max(14, Math.min(rect.left + rect.width / 2 - left, tipRect.width - 14));
        el.style.left = `${Math.round(left)}px`;
        el.style.top = `${Math.round(top)}px`;
        el.style.setProperty('--arrow-x', `${Math.round(arrowX)}px`);
        el.classList.toggle('badge-tooltip--below', below);
    };

    const show = badge => {
        const el = getTip();
        el.querySelector('.badge-tooltip__name').textContent = badge.dataset.badgeName || '';
        el.querySelector('.badge-tooltip__text').textContent = badge.dataset.badgeText || '';
        activeBadge = badge;
        badge.setAttribute('aria-describedby', 'badge-tooltip');
        el.id = 'badge-tooltip';
        el.classList.add('badge-tooltip--visible');
        place(badge);
    };

    const hide = () => {
        if (activeBadge) activeBadge.removeAttribute('aria-describedby');
        activeBadge = null;
        if (tip) tip.classList.remove('badge-tooltip--visible');
    };

    const badgeFrom = event => (event.target instanceof Element ? event.target.closest('.dev-badge[data-badge-name]') : null);

    document.addEventListener('mouseover', event => {
        const badge = badgeFrom(event);
        if (badge && badge !== activeBadge) show(badge);
    });
    document.addEventListener('mouseout', event => {
        const badge = badgeFrom(event);
        if (badge && !badge.contains(event.relatedTarget)) hide();
    });
    document.addEventListener('focusin', event => {
        const badge = badgeFrom(event);
        if (badge) show(badge);
    });
    document.addEventListener('focusout', event => {
        if (badgeFrom(event)) hide();
    });
    // Touch: tap a badge to open it, tap anywhere else to close it.
    document.addEventListener('click', event => {
        const badge = badgeFrom(event);
        if (badge && badge !== activeBadge) show(badge);
        else if (!badge) hide();
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') hide();
    });
    window.addEventListener('scroll', hide, { passive: true });
    window.addEventListener('resize', hide);
})();

// ===== Report tabs (Story Points / Bugs / Blockers) =====
function activateReportTab(name, { focus = false } = {}) {
    const tabs = Array.from(document.querySelectorAll('[data-report-tab]'));
    const panels = Array.from(document.querySelectorAll('[data-report-panel]'));
    if (!tabs.some(tab => tab.dataset.reportTab === name)) return;

    tabs.forEach(tab => {
        const active = tab.dataset.reportTab === name;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        if (active && focus) tab.focus();
    });
    panels.forEach(panel => {
        panel.hidden = panel.dataset.reportPanel !== name;
    });

    // Charts built while their panel was hidden have no size: resize the ones now visible.
    const activePanel = panels.find(panel => panel.dataset.reportPanel === name);
    activePanel?.querySelectorAll('canvas').forEach(canvas => {
        if (typeof Chart !== 'undefined') Chart.getChart(canvas)?.resize();
    });
    const track = document.getElementById('sprintTrendScrollTrack');
    if (name === 'story-points' && track && track.scrollLeft === 0 && track.scrollWidth > track.clientWidth) {
        track.scrollLeft = track.scrollWidth;
        updateSprintTrendScrollButtons();
    }
}

(function initReportTabs() {
    const tabs = Array.from(document.querySelectorAll('[data-report-tab]'));
    if (!tabs.length) return;
    tabs.forEach((tab, i) => {
        tab.addEventListener('click', () => activateReportTab(tab.dataset.reportTab));
        tab.addEventListener('keydown', event => {
            const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
            if (!step) return;
            event.preventDefault();
            activateReportTab(tabs[(i + step + tabs.length) % tabs.length].dataset.reportTab, { focus: true });
        });
    });
})();

// ===== Info tooltips (i): click toggles (touch), Escape / outside click closes =====
(function initInfoTips() {
    const closeAll = except => {
        document.querySelectorAll('.info-tip.is-open').forEach(tip => {
            if (tip === except) return;
            tip.classList.remove('is-open');
            tip.querySelector('[data-info-tip]')?.setAttribute('aria-expanded', 'false');
        });
    };
    document.addEventListener('click', event => {
        const btn = event.target instanceof Element ? event.target.closest('[data-info-tip]') : null;
        if (!btn) {
            closeAll(null);
            return;
        }
        const tip = btn.closest('.info-tip');
        const open = !tip.classList.contains('is-open');
        closeAll(tip);
        tip.classList.toggle('is-open', open);
        btn.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeAll(null);
    });
})();
