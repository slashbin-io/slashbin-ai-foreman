// Preloaded for every test process (npm test: --import). Workflow tests must not reach GitHub for the
// review bar; they get a fixed one. test/review-bar.test.mjs exercises the real read and the fail-closed gate.
import { setReviewBarReader } from "../dist/review-bar.js";
setReviewBarReader(async () => ({ text: "TEST REVIEW BAR", hash: "test-hash", commit: "0".repeat(40) }));
