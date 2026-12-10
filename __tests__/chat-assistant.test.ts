import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  CHAT_ERROR_REPLY,
  formatChatReply,
  generateChatReply,
} from "@/utils/chat-assistant";

const mockCompletion = jest.fn<
  (
    params: Record<string, unknown>,
    onToken?: (data: { token?: string; accumulated_text?: string }) => void,
  ) => Promise<{ text: string }>
>();
const mockIsOnlineNow = jest.fn<() => Promise<boolean>>();
const mockSearchPhilippinesSkincare = jest.fn<
  (...args: unknown[]) => Promise<{
    textResults: unknown[];
    productCards: unknown[];
    searchQuery: string;
  }>
>();

jest.mock("@react-native-async-storage/async-storage", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("@react-native-async-storage/async-storage/jest/async-storage-mock"),
);

jest.mock("@/utils/supabase", () => ({ supabase: {} }));

jest.mock("@/utils/network", () => ({
  isOnlineNow: () => mockIsOnlineNow(),
}));

jest.mock("@/utils/web-search", () => {
  const actual = jest.requireActual<typeof import("@/utils/web-search")>("@/utils/web-search");
  return {
    ...actual,
    searchPhilippinesSkincare: (...args: unknown[]) => mockSearchPhilippinesSkincare(...args),
  };
});

jest.mock("@/utils/llama", () => ({
  getLlamaContext: jest.fn(async () => ({
    completion: mockCompletion,
  })),
  runExclusive: jest.fn(async <T>(task: () => Promise<T>) => task()),
  preloadLlama: jest.fn(),
  preloadLlamaIfDownloaded: jest.fn(),
  releaseLlama: jest.fn(),
  stopActiveCompletion: jest.fn(),
}));

describe("formatChatReply", () => {
  it("strips closed and unclosed think blocks and special tokens", () => {
    expect(
      formatChatReply("<think>internal reasoning here</think>Use a gentle cleanser.<|im_end|>"),
    ).toBe("Use a gentle cleanser.");

    expect(formatChatReply("<think>unclosed reasoning without end")).toBe("");
  });

  it("caps long rambling responses to 4 sentences", () => {
    const rambling =
      "First sentence. Second sentence! Third sentence? Fourth sentence. Fifth sentence. Sixth sentence.";
    expect(formatChatReply(rambling)).toBe(
      "First sentence. Second sentence! Third sentence? Fourth sentence.",
    );
  });

  it("drops incomplete trailing fragments when complete sentences exist", () => {
    const truncated =
      "Use a gentle cleanser morning and night. Moisturize right after washing while skin is still damp and";
    expect(formatChatReply(truncated)).toBe(
      "Use a gentle cleanser morning and night.",
    );
  });

  it("preserves decimals, domains, and abbreviations without breaking sentences", () => {
    const text =
      "Try a 2.5% benzoyl peroxide wash at pH 5.5. Dr. Reyes notes you can check watsons.com.ph. Patch test first.";
    expect(formatChatReply(text)).toBe(
      "Try a 2.5% benzoyl peroxide wash at pH 5.5. Dr. Reyes notes you can check watsons.com.ph. Patch test first.",
    );
  });

  it("strips markdown formatting, headings, and list markers", () => {
    const markdown =
      "### Tips\n- Use **niacinamide** daily.\n1. Apply *sunscreen* every morning.\n2. Stay hydrated.";
    expect(formatChatReply(markdown)).toBe(
      "Tips Use niacinamide daily. Apply sunscreen every morning. Stay hydrated.",
    );
  });

  it("keeps a short single fragment without ending punctuation", () => {
    expect(formatChatReply("Try a gentle moisturizer")).toBe("Try a gentle moisturizer");
  });
});

describe("generateChatReply offline LLM path", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsOnlineNow.mockResolvedValue(false);
    mockSearchPhilippinesSkincare.mockResolvedValue({
      textResults: [],
      productCards: [],
      searchQuery: "",
    });
  });

  it("passes bounded Qwen3 params, keeps system prompt static, skips web search when offline, and trims long output", async () => {
    mockCompletion.mockResolvedValueOnce({
      text:
        "<think>Thinking step by step...</think>Sentence one. Sentence two. Sentence three. Sentence four. Sentence five is cut off",
    });

    const reply = await generateChatReply([
      { role: "user", content: "What niacinamide serum helps with acne?" },
    ]);

    expect(mockSearchPhilippinesSkincare).not.toHaveBeenCalled();
    expect(mockCompletion).toHaveBeenCalledTimes(1);

    const callArg = mockCompletion.mock.calls[0][0] as unknown as {
      messages: { role: string; content: string }[];
      n_predict: number;
      enable_thinking: boolean;
      force_pure_content: boolean;
      penalty_repeat: number;
      top_k: number;
      stop: string[];
      chat_template_kwargs: { enable_thinking: boolean };
    };
    expect(callArg.n_predict).toBe(112);
    expect(callArg.enable_thinking).toBe(false);
    expect(callArg.force_pure_content).toBe(true);
    expect(callArg.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(callArg.penalty_repeat).toBe(1.15);
    expect(callArg.top_k).toBe(40);
    expect(callArg.stop).toContain("<|im_end|>");

    // System message stays static across turns; per-turn knowledge attaches to last user turn.
    const systemMsg = callArg.messages.find((m) => m.role === "system")?.content ?? "";
    const lastUserMsg = callArg.messages[callArg.messages.length - 1]?.content ?? "";
    expect(systemMsg).not.toContain("DERMATOLOGIST-RECOMMENDED INGREDIENTS");
    expect(lastUserMsg).toContain("KNOWLEDGE:");

    expect(reply.text).toMatch(
      /^Sentence one\. Sentence two\. Sentence three\. Sentence four\./,
    );
    expect(reply.text).not.toContain("Sentence five");
  });

  it("skips web search for general skincare questions even when online, but searches for online shopping queries", async () => {
    mockIsOnlineNow.mockResolvedValue(true);
    mockCompletion.mockResolvedValue({ text: "Niacinamide helps calm redness and balance oil." });

    await generateChatReply([{ role: "user", content: "What is niacinamide?" }]);
    expect(mockSearchPhilippinesSkincare).not.toHaveBeenCalled();

    await generateChatReply([{ role: "user", content: "Where can I buy niacinamide online?" }]);
    expect(mockSearchPhilippinesSkincare).toHaveBeenCalledTimes(1);
  });

  it("streams cleaned partial tokens to onToken callback", async () => {
    mockCompletion.mockImplementationOnce(async (_params, cb) => {
      cb?.({ token: "<think>hidden" });
      cb?.({ token: "</think>Try " });
      cb?.({ token: "**niacinamide**." });
      return { text: "<think>hidden</think>Try **niacinamide**." };
    });

    const partials: string[] = [];
    const reply = await generateChatReply(
      [{ role: "user", content: "What helps redness?" }],
      undefined,
      undefined,
      (partial) => partials.push(partial),
    );

    expect(partials).toEqual(["Try", "Try niacinamide."]);
    expect(reply.text).toBe("Try niacinamide.");
  });

  it("falls back to CHAT_ERROR_REPLY when model output is empty or think-only", async () => {
    mockCompletion.mockResolvedValueOnce({
      text: "<think>only reasoning and no visible reply",
    });

    const reply = await generateChatReply([{ role: "user", content: "Can I use vitamin c?" }]);
    expect(reply.text).toBe(CHAT_ERROR_REPLY);
  });
});

describe("generateChatReply greetings and identity fast-path", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsOnlineNow.mockResolvedValue(false);
  });

  it("greets cleanly as Nerma without invoking the LLM or attaching evidence", async () => {
    const anon = await generateChatReply([{ role: "user", content: "Hi!" }]);
    expect(anon.text).toContain("Nerma");
    expect(anon.evidence).toBeUndefined();
    expect(anon.phProducts).toBeUndefined();

    const named = await generateChatReply(
      [{ role: "user", content: "Hi" }],
      { first_name: "Arn", main_concerns: "dryness" },
    );
    expect(named.text).toContain("Hi Arn!");
    expect(named.text).toContain("Nerma");
    expect(named.evidence).toBeUndefined();
    expect(mockCompletion).not.toHaveBeenCalled();
  });

  it("identifies as Nerma (AI, not a doctor) on identity and dermatologist questions", async () => {
    const who = await generateChatReply([{ role: "user", content: "Who are you?" }]);
    expect(who.text).toContain("Nerma");
    expect(who.text.toLowerCase()).toContain("not a doctor");

    const name = await generateChatReply([{ role: "user", content: "What is your name?" }]);
    expect(name.text).toContain("Nerma");

    const doc = await generateChatReply([{ role: "user", content: "Are you a dermatologist?" }]);
    expect(doc.text).toContain("Nerma");
    expect(doc.text.toLowerCase()).toContain("not a doctor");
    expect(mockCompletion).not.toHaveBeenCalled();
  });

  it("still routes greeting + skincare question to the LLM and keeps user-name questions on profile", async () => {
    mockCompletion.mockResolvedValueOnce({
      text: "Niacinamide can help calm breakouts and balance oil.",
    });

    const mixed = await generateChatReply([{ role: "user", content: "Hi, what helps with acne?" }]);
    expect(mockCompletion).toHaveBeenCalledTimes(1);
    expect(mixed.text).toContain("Niacinamide");

    const myName = await generateChatReply(
      [{ role: "user", content: "What is my name?" }],
      { first_name: "Arn" },
    );
    expect(myName.text).toBe("Your name is Arn.");
    expect(mockCompletion).toHaveBeenCalledTimes(1);
  });
});
