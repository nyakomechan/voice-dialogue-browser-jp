use std::io::Cursor;
use tract_onnx::prelude::*;
use wasm_bindgen::prelude::*;

const INPUT_SAMPLES: usize = 576; // 64 context + 512 frame @ 16kHz
const STATE_LEN: usize = 2 * 1 * 128; // [2, 1, 128]
const SAMPLE_RATE: i64 = 16_000;

type RunnableModel = SimplePlan<TypedFact, Box<dyn TypedOp>, Graph<TypedFact, Box<dyn TypedOp>>>;

#[wasm_bindgen]
pub struct SileroVadV5 {
    model: RunnableModel,
}

#[wasm_bindgen]
impl SileroVadV5 {
    /// Silero VAD v5 ONNX モデルのバイト列から推論器を初期化する。
    /// 注: Silero VAD v5 の ONNX には If ノードが含まれる場合があるため、
    /// 事前に 16kHz 専用に固定化した ONNX を渡すか tract 対応版を使用する。
    #[wasm_bindgen(constructor)]
    pub fn new(model_bytes: &[u8]) -> Result<SileroVadV5, JsValue> {
        let mut cursor = Cursor::new(model_bytes);
        let model = tract_onnx::onnx()
            .model_for_read(&mut cursor)
            .map_err(|e| JsValue::from_str(&format!("ONNX load error: {e}")))?
            .with_input_fact(0, f32::fact([1, INPUT_SAMPLES]).into())
            .map_err(|e| JsValue::from_str(&format!("input fact error: {e}")))?
            .with_input_fact(1, f32::fact([2, 1, 128]).into())
            .map_err(|e| JsValue::from_str(&format!("state fact error: {e}")))?
            .with_input_fact(2, i64::fact([1]).into())
            .map_err(|e| JsValue::from_str(&format!("sr fact error: {e}")))?
            .into_optimized()
            .map_err(|e| JsValue::from_str(&format!("optimize error: {e}")))?
            .into_runnable()
            .map_err(|e| JsValue::from_str(&format!("runnable error: {e}")))?;

        Ok(Self { model })
    }

    /// 576 サンプル (context 64 + frame 512) と state (256 floats) を受け取り、
    /// 発話確率 [0, 1] を返しつつ state256 をインプレース更新する。
    pub fn infer(&self, input576: &[f32], state256: &mut [f32]) -> Result<f32, JsValue> {
        if input576.len() != INPUT_SAMPLES {
            return Err(JsValue::from_str("input576 must have length 576"));
        }
        if state256.len() != STATE_LEN {
            return Err(JsValue::from_str("state256 must have length 256"));
        }

        let input_tensor = tract_ndarray::Array2::from_shape_vec((1, INPUT_SAMPLES), input576.to_vec())
            .map_err(|e| JsValue::from_str(&e.to_string()))?
            .into_tensor();
        let state_tensor = tract_ndarray::Array3::from_shape_vec((2, 1, 128), state256.to_vec())
            .map_err(|e| JsValue::from_str(&e.to_string()))?
            .into_tensor();
        let sr_tensor = tract_ndarray::arr1(&[SAMPLE_RATE]).into_tensor();

        let outputs = self
            .model
            .run(tvec!(input_tensor.into(), state_tensor.into(), sr_tensor.into()))
            .map_err(|e| JsValue::from_str(&format!("infer error: {e}")))?;

        let prob = outputs[0]
            .to_array_view::<f32>()
            .map_err(|e| JsValue::from_str(&e.to_string()))?
            .iter()
            .next()
            .copied()
            .unwrap_or(0.0);

        let next_state = outputs[1]
            .to_array_view::<f32>()
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        for (dst, src) in state256.iter_mut().zip(next_state.iter()) {
            *dst = *src;
        }

        Ok(prob)
    }
}
