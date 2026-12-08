export default {
  routes: [
    {
      method: 'POST',
      path: '/fish-realtime/ticket',
      handler: 'stt.fishRealtimeTicket',
      config: {
        auth: {},
        middlewares: ['global::quota-check'],
      },
    },
    {
      method: 'POST',
      path: '/fish-voice/session',
      handler: 'stt.fishSession',
      config: {
        auth: {},
        middlewares: ['global::quota-check'],
      },
    },
    {
      method: 'POST',
      path: '/stt',
      handler: 'stt.transcribe',
      config: {
        auth: {},
        middlewares: ['global::quota-check'],
      },
    },
  ],
}
