# System Architecture — Night Watch Service

## 1. Tech Stack
- **Runtime & Framework:** Node.js + Express
- **Database:** MongoDB (via Mongoose)
- **Deployment:** Vercel (HTTPS serverless deployment)

## 2. Proposed Folder Structure
```text
├── api/
│   └── index.js                 # Vercel entry point exporting Express app
├── src/
│   ├── app.js                   # Express middleware, JSON error handler, routes
│   ├── config/
│   │   ├── env.js               # Environment config validation
│   │   └── db.js                # Cached MongoDB connection for serverless reuse
│   ├── models/
│   │   └── session.model.js     # Session state, ledger, events, rules, idempotency records
│   ├── controllers/
│   │   ├── health.controller.js
│   │   └── decide.controller.js
│   ├── services/
│   │   ├── validation.service.js
│   │   ├── ordering.service.js
│   │   ├── ruleCompiler.service.js
│   │   ├── ruleEvaluator.service.js
│   │   ├── featureEngine.service.js
│   │   └── ledger.service.js
│   ├── routes/
│   │   └── index.js
│   ├── middlewares/
│   │   └── error.middleware.js
│   └── utils/
│       └── time.js              # Asia/Dhaka (+06:00) parsing, hour extraction, day diff
├── .env.example
├── .gitignore
├── package.json
├── vercel.json
└── README.md
