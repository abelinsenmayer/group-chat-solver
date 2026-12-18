export type Person = {
  name: string
  availability: {
    start: string
    end: string
  }
  location: {
    latitude: number
    longitude: number
  }
  preferences: string
}

export type GeoJsonGeometry =
  | {
    type: 'Polygon'
    coordinates: number[][][]
  }
  | {
    type: 'MultiPolygon'
    coordinates: number[][][][]
  }

export type EventTimelineResponse = {
  status: 'ok' | 'no_common_availability'
  common_window: { start: string; end: string } | null
  optimal_start_time: string | null
  optimal_end_time: string | null
}

export type ReachableAreaResult = {
  person: Person
  travel_time_minutes: number
  area: GeoJsonGeometry
}

export type ReachableAreaResponse = {
  status: 'ok' | 'no_common_availability' | 'no_common_reachable_area'
  optimal_start_time: string | null
  people: ReachableAreaResult[]
  overlap: GeoJsonGeometry | null
}

export type SolveRestaurantsResponse = {
  run_id: string
  status: string
}

export type RestaurantSuggestion = {
  id: string
  name: string
  address: string | null
  coordinates: [number, number]
}

export type SolveRestaurantsEvent =
  | { type: 'planner_started'; round: number }
  | { type: 'planner_suggestions'; round: number; suggestions: RestaurantSuggestion[] }
  | { type: 'judge_questioning'; person: string; suggestion_id: string }
  | { type: 'researcher_started'; suggestion_id: string }
  | { type: 'researcher_done'; suggestion_id: string }
  | { type: 'judge_evaluating'; person: string; suggestion_id: string }
  | {
      type: 'judge_verdict'
      person: string
      suggestion_id: string
      verdict: 'approved' | 'rejected'
      short_reason: string | null
      feedback: string | null
    }
  | { type: 'round_complete'; round: number; accepted_ids: string[] }
  | { type: 'final_result'; status: 'consensus' | 'no_consensus' | 'no_restaurants_found'; suggestions: RestaurantSuggestion[] }
  | { type: 'error'; message: string }

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? '' : 'http://127.0.0.1:8000')

// CloudFront's origin access control (OAC) signs requests to our Lambda function URL origin
// using SigV4, but for POST/PUT requests it relies on the caller to supply the payload hash:
// without an `x-amz-content-sha256` header matching the actual body, the signature CloudFront
// computes won't match what Lambda expects, and every such request is rejected with
// "The request signature we calculated does not match the signature you provided." GET requests
// with no body (like fetchPeople) are unaffected, which is why only our POST endpoints saw this.
async function sha256Hex(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function postJson(path: string, payload: unknown, signal?: AbortSignal): Promise<Response> {
  const body = JSON.stringify(payload)
  return fetch(`${apiBaseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-amz-content-sha256': await sha256Hex(body) },
    body,
    signal,
  })
}

export async function fetchPeople(signal?: AbortSignal): Promise<Person[]> {
  const response = signal
    ? await fetch(`${apiBaseUrl}/api/people`, { signal })
    : await fetch(`${apiBaseUrl}/api/people`)

  if (!response.ok) {
    throw new Error('Unable to load sample people.')
  }

  return response.json() as Promise<Person[]>
}

export async function wakeUpBackend(signal?: AbortSignal): Promise<void> {
  const response = signal
    ? await fetch(`${apiBaseUrl}/api/wakeup`, { signal })
    : await fetch(`${apiBaseUrl}/api/wakeup`)

  if (!response.ok) {
    throw new Error('Backend is not ready.')
  }
}

export async function fetchEventTimeline(people: Person[], signal?: AbortSignal): Promise<EventTimelineResponse> {
  const response = await postJson('/api/event-timeline', { people }, signal)

  if (!response.ok) {
    throw new Error('Unable to load event timeline.')
  }

  return response.json() as Promise<EventTimelineResponse>
}

export async function fetchReachableAreas(
  people: Person[],
  eventStartTime?: string,
  signal?: AbortSignal,
): Promise<ReachableAreaResponse> {
  const response = await postJson(
    '/api/reachable-areas',
    { people, ...(eventStartTime ? { event_start_time: eventStartTime } : {}) },
    signal,
  )

  if (!response.ok) {
    throw new Error('Unable to load reachable areas.')
  }

  return response.json() as Promise<ReachableAreaResponse>
}

export async function fetchSolveRestaurants(
  people: Person[],
  overlap: GeoJsonGeometry,
  signal?: AbortSignal,
): Promise<SolveRestaurantsResponse> {
  const response = await postJson('/api/solve-restaurants', { people, overlap }, signal)

  if (!response.ok) {
    if (response.status === 422) {
      throw new Error('The input could not be processed or contained a security risk. Try rephrasing custom inputs.')
    }
    throw new Error('Unable to start the restaurant solver.')
  }

  return response.json() as Promise<SolveRestaurantsResponse>
}

// EventSource auto-reconnects whenever the connection drops — including after the
// server ends the stream normally. Left alone, a finished run's page would retry a
// dead endpoint forever (one Lambda invoke every ~3s per idle tab). We therefore
// close the source ourselves on terminal events and after a few failed reconnects.
const MAX_SSE_RECONNECT_ATTEMPTS = 3

export function subscribeSolveRestaurantsEvents(
  runId: string,
  onEvent: (event: SolveRestaurantsEvent) => void,
): () => void {
  const source = new EventSource(`${apiBaseUrl}/api/solve-restaurants/${runId}/events`)
  let failedReconnects = 0

  source.onmessage = (message) => {
    failedReconnects = 0
    const event = JSON.parse(message.data) as SolveRestaurantsEvent
    onEvent(event)
    if (event.type === 'final_result' || event.type === 'error') {
      source.close()
    }
  }
  source.onerror = () => {
    failedReconnects += 1
    if (failedReconnects >= MAX_SSE_RECONNECT_ATTEMPTS) {
      source.close()
    }
  }
  return () => source.close()
}
