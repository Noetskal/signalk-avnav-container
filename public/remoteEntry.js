/*
 * Plugin configuration panel for the Signal K Admin UI.
 * A hand-written Module Federation container: no build step, React comes from the host.
 * Titles, descriptions and defaults of the settings come from the plugin's schema.
 * The plugin also converts settings saved by an earlier version.
 */
;(() => {
  'use strict'
  const API = '/plugins/signalk-avnav-container'
  let React = null
  let shared = null

  // What AvNav reports about its Signal K connection, in the order shown.
  const REPORTS = { main: 'Data', authentication: 'Login', ais: 'AIS', charts: 'Charts', write: 'Sending', courseProvider: 'Course' }
  // Only shown if something is wrong.
  const ONLY_ERRORS = ['write', 'courseProvider']

  // An o-charts USB dongle as AvNav sees it.
  const DONGLE = {
    none: 'No dongle plugged in',
    hidden: 'Plugged in, but o-charts is turned off',
    locked: 'Plugged in, but not released on the host',
    ready: 'Plugged in and released'
  }
  // The plugin's own access to Signal K: colour and text.
  const ACCESS = {
    checking: ['AMBER', 'Checking the access to Signal K'],
    unsecured: ['GREEN', 'Not needed, Signal K runs without security'],
    pending: ['AMBER', 'Waiting for approval in Signal K'],
    denied: ['RED', 'Denied in Signal K'],
    blocked: ['RED', 'Signal K does not accept access requests'],
    approved: ['GREEN', 'Approved, no password needed'],
    readonly: ['AMBER', 'Approved for reading only']
  }
  const UDEV_COMMANDS = [
    `echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="1547", ATTR{idProduct}=="1000", MODE="0666"' | sudo tee /etc/udev/rules.d/98-sglock.rules`,
    'sudo udevadm control --reload-rules'
  ].join('\n')

  const GREEN = '#10b981'
  const RED = '#ef4444'
  const AMBER = '#f59e0b'
  const GREY = '#9ca3af'
  const COLORS = { GREEN, RED, AMBER }
  const S = {
    root: { maxWidth: 640, fontSize: 14, color: '#333' },
    section: { margin: '28px 0 10px', fontSize: 13, fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase', color: '#777' },
    card: { padding: '14px 18px', background: '#f8f9fa', border: '1px solid #dfe3e6', borderRadius: 10 },
    status: { display: 'flex', alignItems: 'center', gap: 14 },
    icon: { width: 44, height: 44, flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: 10, background: '#0369a1', color: '#fff', fontWeight: 700 },
    title: { fontSize: 16, fontWeight: 600 },
    meta: { fontSize: 12, color: '#6b7280', overflowWrap: 'anywhere' },
    dot: { width: 10, height: 10, flex: 'none', borderRadius: '50%', display: 'inline-block' },
    report: { display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 6, fontSize: 13 },
    row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px', minHeight: 34, marginBottom: 6 },
    label: { flex: '0 0 200px', margin: 0, fontWeight: 500, color: '#555' },
    control: { flex: '1 1 240px', minWidth: 0 },
    hint: { fontSize: 12, color: '#6b7280' },
    error: { fontSize: 12, color: '#991b1b' },
    input: { width: 260, maxWidth: '100%', padding: '6px 10px', border: '1px solid #ccc', borderRadius: 6, background: '#fff', color: '#333' },
    short: { width: 110 },
    choice: { display: 'flex', alignItems: 'baseline', margin: '6px 0' },
    choiceLabel: { margin: 0, fontWeight: 500, color: '#555', overflowWrap: 'anywhere' },
    checkbox: { width: 16, height: 16, verticalAlign: 'middle', marginRight: 8 },
    summary: { margin: '10px 0', cursor: 'pointer', fontWeight: 500, color: '#2563eb' },
    actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 14 },
    button: { padding: '6px 14px', borderRadius: 6, border: '1px solid transparent', fontSize: 13, fontWeight: 600, cursor: 'pointer', textDecoration: 'none' },
    primary: { background: '#2563eb', color: '#fff' },
    secondary: { background: '#eef2f6', borderColor: '#d5dde5', color: '#374151' },
    disabled: { opacity: 0.5, cursor: 'not-allowed' },
    notice: { marginTop: 10, padding: '10px 14px', borderRadius: 8, border: '1px solid', fontSize: 13 },
    warn: { background: '#fffbeb', borderColor: '#fde68a', color: '#92400e' },
    info: { background: '#eff6ff', borderColor: '#bfdbfe', color: '#1e40af' },
    bad: { background: '#fef2f2', borderColor: '#fecaca', color: '#991b1b' },
    log: { maxHeight: 260, overflow: 'auto', margin: '12px 0 0', padding: '8px 10px', background: '#fff', border: '1px solid #dfe3e6', borderRadius: 6, fontSize: 11, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }
  }

  async function call (path, body) {
    const res = await fetch(API + path, {
      credentials: 'include',
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    })
    if (res.status === 401 || res.status === 403) throw new Error('Please log in as admin.')
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.message || `Plugin not reachable (${res.status}).`)
    return data
  }

  /** Returns why a value is not allowed, or null. An empty number means the default. */
  function problem (field, value) {
    if (field.type !== 'integer' || value === undefined) return null
    const { minimum = -Infinity, maximum = Infinity } = field
    if (Number.isInteger(value) && value >= minimum && value <= maximum) return null
    return maximum === Infinity ? `At least ${minimum}` : `${minimum} to ${maximum}`
  }

  function Panel (props) {
    const h = React.createElement
    const [form, setForm] = React.useState(() => props.configuration || {})
    const [saved, setSaved] = React.useState(form)
    const [schema, setSchema] = React.useState(null)
    // undefined = not loaded yet, null = unknown
    const [devices, setDevices] = React.useState(undefined)
    const [versions, setVersions] = React.useState(undefined)
    const [state, setState] = React.useState(null)
    // Why the plugin did not answer
    const [failure, setFailure] = React.useState(null)
    const [updating, setUpdating] = React.useState(false)
    const [updateNote, setUpdateNote] = React.useState(null)
    // null = hidden
    const [log, setLog] = React.useState(null)

    React.useEffect(() => {
      let alive = true
      let timer = null
      const update = async () => {
        try {
          const next = await call('/state')
          if (alive) {
            setState(next)
            setFailure(null)
          }
        } catch (e) {
          if (alive) {
            setState(null)
            setFailure(e.message)
          }
        }
        if (alive) timer = setTimeout(update, 3000)
      }
      const load = async () => {
        try {
          const { properties, options } = await call('/settings', props.configuration || {})
          if (!alive) return
          setForm(options)
          setSaved(options)
          setSchema(properties)
        } catch {
          // The status shows why. A restart of Signal K may be in progress.
          if (alive) setTimeout(load, 3000)
        }
      }
      load()
      loadDevices()
      update()
      return () => {
        alive = false
        clearTimeout(timer)
      }
    }, [])

    async function loadDevices () {
      setDevices(undefined)
      try {
        setDevices((await call('/usb')).devices)
      } catch {
        setDevices(null)
      }
    }

    async function loadVersions () {
      if (Array.isArray(versions)) return
      try {
        setVersions((await call('/versions')).versions)
      } catch {
        setVersions(null)
      }
    }

    const section = title => h('h2', { style: S.section }, title)
    const button = (text, onClick, look, disabled) => h('button', {
      type: 'button',
      disabled,
      onClick,
      style: { ...S.button, ...S[look], ...(disabled && S.disabled) }
    }, text)

    const row = (id, label, control, hint, error) => h('div', { key: id, style: S.row },
      h('label', { htmlFor: id, style: S.label }, label),
      h('div', { style: S.control },
        control,
        hint && h('div', { id: id + '-hint', style: S.hint }, hint),
        error && h('div', { role: 'alert', style: S.error }, error)))

    function input (key, field, value, change, error = problem(field, value)) {
      const id = 'avnav-' + key
      const current = value ?? field.default
      const common = { id, 'aria-describedby': field.description && id + '-hint' }
      let control
      if (field.type === 'boolean') {
        control = h('input', { ...common, type: 'checkbox', style: S.checkbox, checked: current, onChange: e => change(e.target.checked) })
      } else if (field.type === 'integer') {
        control = h('input', {
          ...common,
          type: 'number',
          style: { ...S.input, ...S.short },
          placeholder: field.default,
          value: value ?? '',
          onChange: e => change(e.target.value === '' ? undefined : Number(e.target.value))
        })
      } else {
        const secret = key === 'password'
        control = h('input', {
          ...common,
          type: secret ? 'password' : 'text',
          autoComplete: secret ? 'new-password' : 'off',
          style: S.input,
          value: current,
          onChange: e => change(e.target.value)
        })
      }
      return row(id, field.title, control, field.description, error)
    }

    const set = values => setForm({ ...form, ...values })
    const handler = form.handler || {}
    const option = key => input(key, schema[key], form[key], value => set({ [key]: value }))
    const handlerFields = schema && schema.handler.properties
    const handlerOption = key => input(key, handlerFields[key], handler[key],
      value => set({ handler: { ...handler, [key]: value } }))
    const handlerValue = key => handler[key] ?? handlerFields[key].default

    const requesting = !!form.accessRequest
    const portProblem = schema && (problem(schema.port, form.port) || (form.port === 8083 ? 'Reserved for o-charts' : null))
    const invalid = portProblem ? [schema.port.title] : []
    const dirty = JSON.stringify(form) !== JSON.stringify(saved)

    async function update () {
      setUpdating(true)
      setUpdateNote(null)
      try {
        const before = state.version
        const next = await call('/update', {})
        setState(next)
        // A replaced container needs a moment before it answers again.
        if (!next.failed) setUpdateNote(next.version && next.version === before ? 'No newer version installed.' : 'AvNav is restarting with the new version.')
      } catch (e) {
        setUpdateNote(e.message)
      }
      setUpdating(false)
    }

    async function toggleLog () {
      if (log !== null) return setLog(null)
      try {
        const { lines } = await call('/log')
        setLog(lines.join('\n') || 'The log is empty.')
      } catch (e) {
        setLog(e.message)
      }
    }

    const report = (key, title, color, text) => h('div', { key, style: S.report },
      h('span', { style: { ...S.dot, background: color } }),
      h('span', { style: { flex: '0 0 60px', fontWeight: 500 } }, title),
      h('span', { style: { ...S.meta, flex: 1, minWidth: 0 } }, text))

    /** What the user has to do for the access without a password. */
    function accessNotice ({ state, openForAll }) {
      const link = (href, text) => h('a', { href: '/admin/#/security/' + href }, text)
      const notice = (look, ...content) => h('div', { role: 'status', style: { ...S.notice, ...S[look] } }, ...content)
      if (state === 'pending') return notice('warn', 'Approve “AvNav” under ', link('access/requests', 'Security → Access Requests'), '. Until then AvNav can only read what Signal K shows without a login, and send nothing.')
      if (state === 'denied') return notice('warn', 'To ask again, press Save below and then approve “AvNav” under ', link('access/requests', 'Security → Access Requests'), '.')
      if (state === 'blocked') return notice('warn', 'Turn on “Allow New Device Registration” in the ', link('settings', 'Signal K security settings'), '. The plugin then asks again.')
      if (state === 'readonly') return notice('warn', 'AvNav cannot send waypoints and alarms. Give the device “AvNav” read/write permission under ', link('devices', 'Security → Devices'), '.')
      if (state === 'approved' && openForAll) return notice('info', 'AvNav no longer needs “Allow Readonly Access”. You can turn it off in the ', link('settings', 'Signal K security settings'), ' if no other device reads Signal K without a login.')
      return null
    }

    function statusCard () {
      const access = state && state.access
      const up = !!(state && state.container === 'running')
      const ready = up && !!state.version
      const color = !state || !state.enabled ? GREY : state.failed || (state.container && !up) ? RED : ready ? GREEN : AMBER

      let text = failure || 'Loading'
      if (state) {
        text = !state.enabled ? 'The plugin is disabled.' : state.container && !up ? `The container is not running (${state.container}).` : state.text
      }
      const reports = Object.keys(REPORTS)
        // With its own access the plugin knows more than AvNav about the login.
        .filter(name => !(access && name === 'authentication'))
        .map(name => state && state.signalk && state.signalk.find(item => item.name === name))
        .filter(Boolean)
        .filter(item => !ONLY_ERRORS.includes(item.name) || item.status === 'ERROR')
        // Nothing can be sent before the approval, which has its own notice.
        .filter(item => !(item.name === 'write' && access && access.state !== 'approved'))

      const dongle = up ? state.dongle : null

      return h('div', { style: S.card },
        h('div', { style: S.status },
          h('div', { style: S.icon, 'aria-hidden': true }, 'AN'),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: S.title }, 'AvNav', state && state.version ? ' ' + state.version : ''),
            h('div', { role: 'status', style: S.meta }, text)),
          h('span', { style: { ...S.dot, background: color } })),
        (access || reports.length > 0) && h('div', { style: { marginTop: 10 } },
          h('div', { style: { ...S.meta, fontWeight: 600 } }, 'Connection to Signal K'),
          access && report('access', 'Access', COLORS[ACCESS[access.state][0]], ACCESS[access.state][1]),
          reports.map(item => report(item.name, REPORTS[item.name], item.status === 'NMEA' ? GREEN : item.status === 'ERROR' ? RED : AMBER, item.info))),
        access && accessNotice(access),
        state && state.routes && h('div', { style: { marginTop: 10 } },
          h('div', { style: { ...S.meta, fontWeight: 600 } }, 'Routes'),
          report('routes', 'Sync', state.routes.error ? RED : GREEN,
            state.routes.error || (state.routes.synced === 1 ? '1 route is the same in AvNav and Signal K' : state.routes.synced + ' routes are the same in AvNav and Signal K'))),
        // AvNav reads without its login, so Signal K has to allow that.
        !access && reports.length > 0 && state.signalk.some(item => item.name !== 'authentication' && item.info.includes('HTTP Error 401')) && h('div', { role: 'alert', style: { ...S.notice, ...S.warn } },
          'Signal K refuses to let AvNav read data. AvNav only uses its login for sending, so enable “Allow Readonly Access” in the ',
          h('a', { href: '/admin/#/security/settings' }, 'Signal K security settings'),
          '. Everyone on your network can then read Signal K data without logging in, but not change it.'),
        // Without a dongle this only matters to those who gave AvNav devices.
        dongle && (dongle !== 'none' || saved.ocharts) && h('div', { style: { marginTop: 10 } },
          h('div', { style: { ...S.meta, fontWeight: 600 } }, 'o-charts USB dongle'),
          h('div', { style: S.report },
            h('span', { style: { ...S.dot, background: dongle === 'ready' ? GREEN : dongle === 'none' ? GREY : AMBER } }),
            h('span', { style: { ...S.meta, flex: 1, minWidth: 0 } }, DONGLE[dongle]))),
        dongle === 'hidden' && !state.ochartsFailing && h('div', { role: 'alert', style: { ...S.notice, ...S.warn } },
          'Turn on “o-charts” under USB devices and save.'),
        dongle === 'locked' && h('div', { role: 'alert', style: { ...S.notice, ...S.warn } },
          'Only root may use the dongle. Run this once on the device running Signal K, not in a container, then unplug the dongle and plug it in again:',
          h('pre', { style: { ...S.log, color: '#333' } }, UDEV_COMMANDS)),
        // Without any visible USB device the o-charts provider crashes at every start.
        state && state.ochartsFailing && h('div', { role: 'alert', style: { ...S.notice, ...S.warn } },
          saved.ocharts
            ? 'The o-charts plugin of AvNav keeps crashing. It needs at least one USB device it can read in /dev/bus/usb.'
            : 'The o-charts plugin of AvNav keeps crashing because it cannot see any USB devices. If you use o-charts, turn on “o-charts” under USB devices and save.'),
        state && state.container && h('div', { style: S.actions },
          up
            ? h('a', { href: `http://${window.location.hostname}:${state.port}/`, target: '_blank', rel: 'noopener', style: { ...S.button, ...S.primary } }, 'Open AvNav')
            : button('Open AvNav', undefined, 'primary', true),
          button(updating ? 'Checking for update…' : 'Update now', update, 'secondary', updating),
          button(log === null ? 'Show log' : 'Hide log', toggleLog, 'secondary')),
        updateNote && h('div', { role: 'status', style: { ...S.hint, marginTop: 8 } }, updateNote),
        state && state.lastUpdateCheck && h('div', { style: { ...S.hint, marginTop: 8 } }, 'Last automatic update check: ' + new Date(state.lastUpdateCheck).toLocaleString()),
        state && state.updatesPaused && h('div', { style: { ...S.hint, marginTop: 8 } }, 'Automatic updates wait until the boat has stopped.'),
        log !== null && h('pre', { style: S.log }, log))
    }

    function usbSection () {
      const all = form.usbDevices === 'all'
      const chosen = all ? [] : form.usbDevices || []
      const known = devices || []
      const titleOf = id => id.replace(/^usb-/, '').replace(/-if\d+(-port\d+)?$/, '').replace(/_+/g, ' ')
      const list = [
        ...known,
        ...chosen.filter(id => !known.some(device => device.id === id)).map(id => ({ id, title: titleOf(id), missing: true }))
      ]
      const toggle = (id, on) => set({ usbDevices: on ? [...chosen, id].sort() : chosen.filter(other => other !== id) })
      const choice = (id, title, checked, change, hint) => h('div', { key: id, style: S.choice },
        h('input', { id, type: 'checkbox', style: S.checkbox, checked, onChange: e => change(e.target.checked), 'aria-describedby': hint && id + '-hint' }),
        h('div', { style: { minWidth: 0 } },
          h('label', { htmlFor: id, style: S.choiceLabel }, title),
          hint && h('div', { id: id + '-hint', style: S.hint }, hint)))

      return h(React.Fragment, null,
        section('USB devices'),
        choice('avnav-ocharts', schema.ocharts.title, !!form.ocharts, value => set({ ocharts: value }), schema.ocharts.description),
        h('div', { style: { ...S.hint, margin: '12px 0 6px' } }, 'GPS, AIS and NMEA devices AvNav reads directly. Leave out devices Signal K or another program uses.'),
        all
          ? h('div', { role: 'status', style: { ...S.notice, ...S.warn } },
            'AvNav currently opens every USB serial device it finds, also a Zigbee dongle another program needs. ',
            h('div', { style: S.actions }, button('Choose devices', () => set({ usbDevices: [] }), 'secondary')))
          : list.map(device => choice('avnav-usb-' + device.id, device.title, chosen.includes(device.id), on => toggle(device.id, on),
            device.missing
              ? devices ? 'Not plugged in' : 'State unknown'
              : device.radio && 'Looks like a radio dongle for Zigbee or similar, not for AvNav.')),
        !all && !list.length && h('div', { role: 'status', style: S.hint },
          devices === undefined ? 'Looking for devices…' : devices ? 'No USB serial devices plugged in.' : 'The plugged in devices are unknown. The Container Manager plugin (1.30 or newer) has to be running.'),
        !all && h('div', { style: { ...S.actions, marginTop: 8 } },
          button(devices === undefined ? 'Searching…' : 'Search again', loadDevices, 'secondary', devices === undefined)))
    }

    function versionRow () {
      const field = schema.imageTag
      const current = form.imageTag || field.default
      const tags = [...new Set([field.default, ...(versions || []), current])]
      return row('avnav-imageTag', field.title, h('select', {
        id: 'avnav-imageTag',
        'aria-describedby': 'avnav-imageTag-hint',
        style: S.input,
        value: current,
        onChange: e => set({ imageTag: e.target.value })
      }, tags.map(tag => h('option', { key: tag, value: tag },
        tag === field.default ? 'Newest (latest)' : tag.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3')))),
      versions === undefined ? 'Loading versions…' : versions ? 'A fixed version is not updated.' : 'The list of versions could not be loaded. Is there an internet connection?')
    }

    return h('div', { style: S.root },
      statusCard(),
      schema && h(React.Fragment, null,
        section('Connection to Signal K'),
        handlerOption('manage'),
        handlerValue('manage') && h(React.Fragment, null,
          handlerOption('sendWp'),
          handlerOption('alarms'),
          row('avnav-login', 'Sign in', h('select', {
            id: 'avnav-login',
            'aria-describedby': 'avnav-login-hint',
            style: S.input,
            value: requesting ? 'request' : 'password',
            onChange: e => set({ accessRequest: e.target.value === 'request' })
          },
          h('option', { value: 'request' }, 'Without a password'),
          h('option', { value: 'password' }, 'With username and password')),
          requesting
            ? 'You approve AvNav once in Signal K. A username and password entered here are deleted when you save.'
            : 'AvNav uses the login only for sending. To read data, it needs “Allow Readonly Access” in Signal K.'),
          !requesting && (handlerValue('sendWp') || handlerValue('alarms')) && ['userName', 'password'].map(handlerOption)),
        option('syncRoutes'),

        usbSection(),

        section('Container'),
        option('autoUpdate'),
        h('details', { onToggle: e => { if (e.target.open) loadVersions() } },
          h('summary', { style: S.summary }, 'Advanced'),
          versionRow(),
          input('port', schema.port, form.port, value => set({ port: value }), portProblem),
          option('dataDir')),

        h('div', { style: S.actions },
          button('Save', () => {
            const next = { ...form }
            if (requesting && handlerValue('manage')) {
              const { userName, password, ...rest } = handler
              next.handler = rest
            }
            props.save(next)
            setForm(next)
            setSaved(next)
          }, 'primary', invalid.length > 0),
          h('span', { style: S.hint }, invalid.length > 0 ? 'Please correct: ' + invalid.join(', ') : dirty ? 'Unsaved changes' : ''))))
  }

  window.signalk_avnav_container = {
    init (shareScope) {
      shared = shareScope
    },
    async get (module) {
      if (module !== './PluginConfigurationPanel') throw new Error('Unknown module ' + module)
      const versions = (shared && shared.react) || {}
      const entry = Object.values(versions)[0]
      if (!entry) throw new Error('The Admin UI did not provide React')
      React = (await entry.get())()
      return () => ({ default: Panel })
    }
  }
})()
