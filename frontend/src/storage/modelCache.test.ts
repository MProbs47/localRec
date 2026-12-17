import { describe, expect, it } from "vitest";
import { buildHfResolveUrl } from "./modelCache";

describe("buildHfResolveUrl", () => {
  it("builds the stable HF Hub resolve URL shape", () => {
    expect(
      buildHfResolveUrl(
        "onnx-community/whisper-large-v3-turbo",
        "onnx/encoder_model_fp16.onnx",
        "main",
      ),
    ).toBe(
      "https://huggingface.co/onnx-community/whisper-large-v3-turbo/resolve/main/onnx/encoder_model_fp16.onnx",
    );
  });

  it('builds the URL against the given revision, not always "main"', () => {
    expect(
      buildHfResolveUrl(
        "onnx-community/wespeaker-voxceleb-resnet34-LM",
        "onnx/model.onnx",
        "deadbeef1234",
      ),
    ).toBe(
      "https://huggingface.co/onnx-community/wespeaker-voxceleb-resnet34-LM/resolve/deadbeef1234/onnx/model.onnx",
    );
  });
});
