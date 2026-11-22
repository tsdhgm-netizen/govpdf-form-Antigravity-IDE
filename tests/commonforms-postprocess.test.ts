import { describe, it, expect } from 'vitest';
import {
  COMMONFORMS_INPUT_SIZE,
  computeLetterbox,
  parseYoloOutput,
  rgbaToNchwFloat32,
} from '../src/core/commonforms-postprocess.ts';

describe('CommonForms ONNX pre/post-processing', () => {
  it('computes symmetric letterbox transform for portrait A4', () => {
    const lb = computeLetterbox(595.5, 842.0, COMMONFORMS_INPUT_SIZE);
    expect(lb.renderHeight).toBe(1216);
    expect(lb.renderWidth).toBeLessThan(1216);
    expect(lb.padY).toBe(0);
    expect(lb.padX).toBeGreaterThan(150);
  });

  it('converts RGBA pixels to normalized NCHW Float32', () => {
    // 2x2 image
    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255,   // (0,0) Red
      0, 255, 0, 255,   // (1,0) Green
      0, 0, 255, 255,   // (0,1) Blue
      255, 255, 255, 255, // (1,1) White
    ]);
    const nchw = rgbaToNchwFloat32(rgba, 2);
    expect(nchw.length).toBe(3 * 4);
    // R plane: [1, 0, 0, 1]
    expect(nchw[0]).toBe(1);
    expect(nchw[1]).toBe(0);
    expect(nchw[3]).toBe(1);
    // G plane: [0, 1, 0, 1]
    expect(nchw[4 + 1]).toBe(1);
    // B plane: [0, 0, 1, 1]
    expect(nchw[8 + 2]).toBe(1);
  });

  it('parses [1, 7, N] YOLO output, applies NMS, and maps back to PDF points', () => {
    const lb = computeLetterbox(608, 1216, 1216); // ptToPx = 1.0, padX = 304, padY = 0
    const numBoxes = 3;
    const data = new Float32Array(7 * numBoxes);

    // Box 0: high-confidence TextBox centered at (304 + 100, 200), size 80x20
    data[0 * numBoxes + 0] = 404;
    data[1 * numBoxes + 0] = 200;
    data[2 * numBoxes + 0] = 80;
    data[3 * numBoxes + 0] = 20;
    data[4 * numBoxes + 0] = 0.91; // class 0 = text

    // Box 1: heavily overlapping lower-confidence duplicate of Box 0 -> should be suppressed by NMS
    data[0 * numBoxes + 1] = 405;
    data[1 * numBoxes + 1] = 201;
    data[2 * numBoxes + 1] = 80;
    data[3 * numBoxes + 1] = 20;
    data[4 * numBoxes + 1] = 0.65;

    // Box 2: separate ChoiceButton (checkbox) at (304 + 50, 300), size 12x12
    data[0 * numBoxes + 2] = 354;
    data[1 * numBoxes + 2] = 300;
    data[2 * numBoxes + 2] = 12;
    data[3 * numBoxes + 2] = 12;
    data[5 * numBoxes + 2] = 0.85; // class 1 = checkbox

    const fields = parseYoloOutput(data, [1, 7, numBoxes], {
      transform: lb,
      pageWidth: 608,
      pageHeight: 1216,
      pageIndex: 0,
    });

    expect(fields).toHaveLength(2);
    expect(fields[0].type).toBe('text');
    expect(fields[0].rect).toEqual({ x: 60, y: 190, width: 80, height: 20 });
    expect(fields[0].source).toBe('commonforms');
    expect(fields[1].type).toBe('checkbox');
    expect(fields[1].rect).toEqual({ x: 44, y: 294, width: 12, height: 12 });
  });
});
