export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Backend API',
    version: '1.0.0',
    description: `Backend for Tomato food delivery: orders, async dispatch, rider location ingestion, live tracking (SSE), payment webhooks, and a grounded AI support agent.

**Authentication**: send \`Authorization: Bearer <JWT>\` for every protected endpoint. SSE clients may also pass \`?token=<JWT>\`.

**Errors**: every non-2xx response uses \`{ "error": { "code", "message", "details"?, "request_id" } }\`.

**Order state machine**: \`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED\`; cancellation from PLACED/ACCEPTED (customer, restaurant, admin) and READY (restaurant/admin only). ACCEPTED requires \`payment_status = paid\`.`,
  },
  servers: [{ url: '/', description: 'This deployment' }],
  tags: [
    { name: 'Health & docs' },
    { name: 'Auth' },
    { name: 'Orders' },
    { name: 'Dispatch & riders' },
    { name: 'Tracking (SSE)' },
    { name: 'Payments' },
    { name: 'AI support' },
    { name: 'Ops' },
    { name: 'Eval hooks' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      webhookSignature: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Signature',
        description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'request_id'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string' },
              details: { nullable: true, description: 'Field errors or extra machine-readable context' },
              request_id: { type: 'string' },
            },
          },
        },
      },
      OrderItem: {
        type: 'object',
        properties: {
          name: { type: 'string', example: 'Margherita Pizza' },
          quantity: { type: 'integer', example: 1 },
          price: { type: 'number', example: 12.5 },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id'],
        description: 'Provide `items` and/or `total`. If `total` is omitted it is computed from items. Delivery defaults to the customer\'s stored location, then the restaurant.',
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            oneOf: [
              { type: 'array', items: { oneOf: [{ type: 'string' }, { $ref: '#/components/schemas/OrderItem' }] } },
            ],
          },
          total: { type: 'number', minimum: 0, example: 24.5 },
          currency: { type: 'string', example: 'USD' },
          delivery_lat: { type: 'number', example: 12.973 },
          delivery_lng: { type: 'number', example: 77.599 },
          delivery_address: { type: 'string', example: '18 Lakeview Road' },
          notes: { type: 'string' },
        },
      },
      Rider: {
        type: 'object',
        nullable: true,
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          lat: { type: 'number', nullable: true },
          lng: { type: 'number', nullable: true },
          last_seen_at: { type: 'string', format: 'date-time', nullable: true },
          online: { type: 'boolean' },
          heading: { type: 'number', nullable: true },
          speed_mps: { type: 'number', nullable: true },
          capacity: { type: 'integer' },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          total: { type: 'number', example: 24.5 },
          currency: { type: 'string', example: 'USD' },
          payment_status: { type: 'string', enum: ['pending', 'paid', 'failed', 'refunded'] },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
          delivery_address: { type: 'string', nullable: true },
          delivery: { type: 'object', properties: { lat: { type: 'number', nullable: true }, lng: { type: 'number', nullable: true } } },
          notes: { type: 'string', nullable: true },
          assigned_rider_id: { type: 'string', format: 'uuid', nullable: true },
          rider: { $ref: '#/components/schemas/Rider' },
          restaurant: {
            type: 'object',
            properties: { id: { type: 'string' }, name: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' } },
          },
          surge_multiplier: { type: 'number', example: 1 },
          delivery_fee: { type: 'number', example: 2 },
          promised_at: { type: 'string', format: 'date-time' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          accepted_at: { type: 'string', format: 'date-time', nullable: true },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
          canceled_at: { type: 'string', format: 'date-time', nullable: true },
          cancel_reason: { type: 'string', nullable: true },
        },
      },
      OfferSummary: {
        type: 'object',
        required: ['offer_id', 'order_id'],
        properties: {
          offer_id: { type: 'string', format: 'uuid' },
          order_id: { type: 'string', format: 'uuid' },
          offered_at: { type: 'string', format: 'date-time' },
          expires_at: { type: 'string', format: 'date-time' },
          expires_in_seconds: { type: 'integer', example: 27 },
          distance_m: { type: 'integer', nullable: true, example: 420 },
          surge_multiplier: { type: 'number', example: 1 },
          bonus: { type: 'number', example: 0 },
          sequence: { type: 'integer', example: 1 },
          total: { type: 'number' },
          currency: { type: 'string' },
          items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
          pickup: {
            type: 'object',
            properties: { restaurant_id: { type: 'string' }, name: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' }, address: { type: 'string' } },
          },
          dropoff: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' }, address: { type: 'string', nullable: true } },
          },
          accept_url: { type: 'string' },
        },
      },
      TrackingEvent: {
        type: 'object',
        description: 'Payload of each SSE `data:` line. `type` is snapshot | order.updated | rider.assigned | rider.location | order.cancelled.',
        properties: {
          type: { type: 'string' },
          order_id: { type: 'string', format: 'uuid' },
          status: { type: 'string' },
          payment_status: { type: 'string' },
          total: { type: 'number' },
          currency: { type: 'string' },
          assigned_rider_id: { type: 'string', nullable: true },
          rider: { $ref: '#/components/schemas/Rider' },
          rider_location: {
            type: 'object',
            nullable: true,
            properties: { lat: { type: 'number' }, lng: { type: 'number' }, updated_at: { type: 'string', format: 'date-time' }, heading: { type: 'number', nullable: true }, speed_mps: { type: 'number', nullable: true } },
          },
          eta_seconds: { type: 'integer', example: 480 },
          eta_at: { type: 'string', format: 'date-time' },
          promised_at: { type: 'string', format: 'date-time' },
          surge_multiplier: { type: 'number' },
          timestamps: { type: 'object' },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
      SupportAnswer: {
        type: 'object',
        properties: {
          answer: { type: 'string' },
          intent: { type: 'string', enum: ['where_is_my_order', 'why_late', 'unknown'] },
          order_id: { type: 'string', nullable: true },
          grounded: { type: 'boolean', example: true },
          generated_by: { type: 'string', enum: ['rules', 'llm'] },
          tool_calls: {
            type: 'array',
            items: {
              type: 'object',
              properties: { tool: { type: 'string' }, arguments: { type: 'object' }, result: {} },
            },
          },
          facts: { type: 'object' },
        },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/api/health': {
      get: {
        tags: ['Health & docs'],
        summary: 'Liveness + dependency health',
        security: [],
        responses: { 200: { description: 'Service health', content: { 'application/json': { schema: { type: 'object' } } } }, 503: { description: 'Degraded', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer (business roles depend on deployment configuration)',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 8 },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'], default: 'customer', description: 'Production deployments reject restaurant/rider self-registration unless ALLOW_PUBLIC_ROLE_REGISTRATION=true.' },
                  name: { type: 'string' },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  address: { type: 'string' },
                  capacity: { type: 'integer', minimum: 1, maximum: 5 },
                  prep_time_minutes: { type: 'integer', minimum: 0, maximum: 120 },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Account created; returns JWT and user' }, 400: { $ref: '#/components/responses/ErrorResponse' }, 403: { $ref: '#/components/responses/ErrorResponse', description: 'Business-role registration is disabled' }, 409: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login with email + password',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } } } } },
        responses: { 200: { description: 'JWT + user' }, 401: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/auth/me': {
      get: { tags: ['Auth'], summary: 'Current user', responses: { 200: { description: 'User profile' }, 401: { $ref: '#/components/responses/ErrorResponse' } } },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (customer) — idempotent',
        description: 'Requires `Idempotency-Key` header. Same key + same body replays the original order (200, `Idempotency-Replayed: true`). Same key + different body returns 409 `IDEMPOTENCY_KEY_REUSED`.',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateOrderRequest' }, example: { restaurant_id: '22222222-2222-4222-8222-222222222222', items: [{ name: 'Margherita Pizza', quantity: 1, price: 12.5 }], delivery_address: '18 Lakeview Road' } } } },
        responses: {
          201: { description: 'Order created in PLACED / payment pending', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          200: { description: 'Idempotent replay of the original order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          400: { $ref: '#/components/responses/ErrorResponse' },
          403: { $ref: '#/components/responses/ErrorResponse' },
          404: { $ref: '#/components/responses/ErrorResponse' },
          409: { $ref: '#/components/responses/ErrorResponse' },
        },
      },
      get: {
        tags: ['Orders'],
        summary: 'List orders scoped to the caller role',
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
        ],
        responses: { 200: { description: '{ orders, count }' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get one order (owner customer, restaurant, assigned rider, admin)',
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        responses: { 200: { description: 'Order JSON', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } }, 403: { $ref: '#/components/responses/ErrorResponse' }, 404: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status (state machine)',
        description: `Actor + payment rules:
- PLACED → ACCEPTED: owning restaurant or admin; payment must be \`paid\` (409 PAYMENT_REQUIRED otherwise).
- ACCEPTED → READY: owning restaurant or admin. READY transaction atomically enqueues a dispatch job.
- READY → PICKED_UP: assigned rider or admin (409 NO_RIDER_ASSIGNED if none).
- PICKED_UP → DELIVERED: assigned rider or admin.
- * → CANCELLED: PLACED/ACCEPTED by owning customer, owning restaurant, or admin; READY by owning restaurant or admin only; never after PICKED_UP. Pending offers are withdrawn atomically.
Illegal transitions return 409 ILLEGAL_TRANSITION.`,
        parameters: [{ $ref: '#/components/parameters/OrderId' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, reason: { type: 'string', maxLength: 300 } } }, example: { status: 'ACCEPTED' } } } },
        responses: { 200: { description: 'Updated order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } }, 400: { $ref: '#/components/responses/ErrorResponse' }, 403: { $ref: '#/components/responses/ErrorResponse' }, 409: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/orders/{id}/history': {
      get: { tags: ['Orders'], summary: 'Order status audit trail', parameters: [{ $ref: '#/components/parameters/OrderId' }], responses: { 200: { description: '{ order_id, history }' } } },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking (SSE)'],
        summary: 'Live tracking stream (text/event-stream)',
        description: `Opens a Server-Sent Events stream. Each message is \`data: <TrackingEvent JSON>\\n\\n\` (unnamed events). The first event is \`type: "snapshot"\`; subsequent events are \`rider.location\` on every rider ping (ETA refreshed), \`rider.assigned\` on offer acceptance, \`order.updated\` on status changes, and \`order.cancelled\`. Heartbeats are SSE comments (\`: ping ...\`). Pass \`?token=<JWT>\` for EventSource clients. Sending \`Accept: application/json\` returns the current snapshot once instead of streaming.`,
        parameters: [{ $ref: '#/components/parameters/OrderId' }, { name: 'token', in: 'query', schema: { type: 'string' }, description: 'JWT alternative for EventSource' }],
        responses: {
          200: { description: 'SSE stream', content: { 'text/event-stream': { schema: { type: 'string', example: 'data: {"type":"snapshot","order_id":"...","status":"READY","eta_seconds":420,...}\\n\\n' } } } },
          401: { $ref: '#/components/responses/ErrorResponse' },
          403: { $ref: '#/components/responses/ErrorResponse' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Dispatch & riders'],
        summary: 'Publish a rider location ping',
        description: 'Upserts the rider\'s live location (GiST-indexed earth point), appends an optional history row, marks the rider online, recomputes ETA for their active orders, and pushes `rider.location` SSE events. Riders silent for 60 seconds are treated as offline everywhere.',
        parameters: [{ $ref: '#/components/parameters/RiderId' }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 }, accuracy_m: { type: 'number' }, heading: { type: 'number', minimum: 0, maximum: 360 }, speed_mps: { type: 'number', minimum: 0 } } }, example: { lat: 12.975, lng: 77.597, speed_mps: 5.2, heading: 90 } } } },
        responses: { 200: { description: '{ ok, rider_id, lat, lng, online, updated_orders }' }, 400: { $ref: '#/components/responses/ErrorResponse' }, 403: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch & riders'],
        summary: 'List the rider\'s active offers',
        parameters: [{ $ref: '#/components/parameters/RiderId' }],
        responses: { 200: { description: 'Active offers', content: { 'application/json': { schema: { type: 'object', required: ['offers'], properties: { offers: { type: 'array', items: { $ref: '#/components/schemas/OfferSummary' } }, count: { type: 'integer' }, server_time: { type: 'string', format: 'date-time' } } } } } } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch & riders'],
        summary: 'Accept a dispatch offer',
        description: 'Atomically validates the offer deadline using the database clock, locks the order and rider rows, checks rider capacity, assigns the order, and marks the offer ACCEPTED. Repeated accepts by the same rider are idempotent. Late accepts return 409 OFFER_EXPIRED and trigger immediate handoff to the next rider. Full capacity returns 409 RIDER_AT_CAPACITY.',
        parameters: [{ $ref: '#/components/parameters/RiderId' }, { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { description: 'Accepted offer + updated order (also returned at top level). Replays include Idempotent-Replayed: true.', content: { 'application/json': { schema: { allOf: [{ $ref: '#/components/schemas/Order' }, { type: 'object', properties: { order: { $ref: '#/components/schemas/Order' }, offer: { $ref: '#/components/schemas/OfferSummary' }, idempotent: { type: 'boolean' } } }] } } } },
          403: { $ref: '#/components/responses/ErrorResponse' },
          404: { $ref: '#/components/responses/ErrorResponse' },
          409: { $ref: '#/components/responses/ErrorResponse', description: 'OFFER_EXPIRED | RIDER_AT_CAPACITY | ORDER_NOT_AVAILABLE | ORDER_ALREADY_ASSIGNED' },
        },
      },
    },
    '/api/riders/{id}/route': {
      get: {
        tags: ['Dispatch & riders'],
        summary: 'Batched route for a rider carrying multiple orders',
        description: 'Greedy nearest-neighbour route: pickups for READY orders first, then drop-offs for all active orders. When a rider has capacity 2 and two active orders, this returns the single batched route (4 stops).',
        parameters: [{ $ref: '#/components/parameters/RiderId' }],
        responses: { 200: { description: '{ rider_id, batch_size, capacity, batched, stops[], total_distance_m, order_ids }' }, 403: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/riders/{id}': {
      get: { tags: ['Dispatch & riders'], summary: 'Rider online status, capacity and current location', parameters: [{ $ref: '#/components/parameters/RiderId' }], responses: { 200: { description: '{ rider, active_orders }' } } },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Mock payment provider webhook (signed)',
        security: [{ webhookSignature: [] }],
        description: `Verifies \`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>\` against the raw request bytes. Timestamps outside ±300s are rejected (401 WEBHOOK_TIMESTAMP_EXPIRED); malformed/forged signatures are rejected (401 WEBHOOK_SIGNATURE_INVALID). Event ids are stored in \`payment_events\`; an exact replay returns 200 with \`duplicate: true\` and is not re-processed; reusing an event id with a different payload returns 409. Amount must equal the order total. Only a paid order may transition PLACED → ACCEPTED.`,
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['id', 'type', 'data'], properties: { id: { type: 'string', example: 'evt_123' }, type: { type: 'string', enum: ['payment.succeeded'] }, data: { type: 'object', required: ['order_id', 'amount'], properties: { order_id: { type: 'string', format: 'uuid' }, amount: { type: 'number', example: 24.5 } } } } }, example: { id: 'evt_123', type: 'payment.succeeded', data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 24.5 } } } } },
        responses: {
          200: { description: 'Processed or exact duplicate acknowledged', content: { 'application/json': { schema: { type: 'object', properties: { received: { type: 'boolean' }, duplicate: { type: 'boolean' }, already_paid: { type: 'boolean' }, event_id: { type: 'string' }, order_id: { type: 'string' }, payment_status: { type: 'string' } } } } } },
          400: { $ref: '#/components/responses/ErrorResponse' },
          401: { $ref: '#/components/responses/ErrorResponse' },
          409: { $ref: '#/components/responses/ErrorResponse' },
          422: { $ref: '#/components/responses/ErrorResponse' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI support'],
        summary: 'Ask "where is my order?" or "why is it late?"',
        description: 'Grounded tool-calling agent. It extracts intent, resolves the caller\'s accessible order, invokes real data tools (`get_order_status`, `get_rider_location`, `classify_delay`, `find_latest_order`, `list_my_orders`), and answers only from tool results. `tool_calls` is returned for auditability. An optional LLM layer can rephrase the grounded draft when configured; it never sources facts.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['question'], properties: { question: { type: 'string', maxLength: 1000, example: 'Why is my order late?' }, order_id: { type: 'string', format: 'uuid', description: 'Optional; defaults to latest active order for the caller' } } }, example: { question: 'Where is my order?' } } } },
        responses: { 200: { description: 'Grounded answer + tool trace', content: { 'application/json': { schema: { $ref: '#/components/schemas/SupportAnswer' } } } }, 400: { $ref: '#/components/responses/ErrorResponse' }, 403: { $ref: '#/components/responses/ErrorResponse' }, 404: { $ref: '#/components/responses/ErrorResponse' } },
      },
    },
    '/api/ops/delays': {
      get: {
        tags: ['Ops'],
        summary: 'Classify delay reasons for ops (admin)',
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } }, { name: 'include_all', in: 'query', schema: { type: 'boolean', default: false } }],
        responses: { 200: { description: 'Flagged orders with primary reason, reasons[], counts by reason' } },
      },
    },
    '/api/ops/overview': { get: { tags: ['Ops'], summary: 'Live operations overview (admin)', responses: { 200: { description: 'Orders by status, online riders, queue stats, SSE subscribers, surge cells' } } } },
    '/api/ops/surge': { get: { tags: ['Ops'], summary: 'Surge cells (admin)', responses: { 200: { description: 'Top local demand/supply cells and multipliers' } } } },
    '/api/eval/actors': {
      post: {
        tags: ['Eval hooks'],
        summary: 'Create eval actors (enabled only with ENABLE_EVAL_ACTORS=true)',
        security: [],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'], properties: { riders: { type: 'integer', minimum: 0, maximum: 1000 }, restaurants: { type: 'integer', minimum: 0, maximum: 500 }, customers: { type: 'integer', minimum: 0, maximum: 1000 }, near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' } } }, rider_capacity: { type: 'integer', minimum: 1, maximum: 5 } } }, example: { riders: 100, restaurants: 10, customers: 20, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 } } } },
        responses: { 201: { description: '{ riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }' }, 400: { $ref: '#/components/responses/ErrorResponse' }, 404: { $ref: '#/components/responses/ErrorResponse', description: 'EVAL_DISABLED when flag is off' } },
      },
    },
  },
};

openApiSpec.components.parameters = {
  OrderId: { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
  RiderId: { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
};
openApiSpec.components.responses = {
  ErrorResponse: {
    description: 'Error response',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  },
};
