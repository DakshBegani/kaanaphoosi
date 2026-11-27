import { createApp } from './app';
import { isMock, MODEL_FAST, MODEL_SMART } from './gemini';

const port = Number(process.env.PORT || 8080);
const app = createApp();
app.listen(port, () => {
  console.log(`Kaanaphoosi server on :${port} | mode=${isMock() ? 'MOCK (rules only)' : 'Gemini'} | smart=${MODEL_SMART} fast=${MODEL_FAST}`);
});
