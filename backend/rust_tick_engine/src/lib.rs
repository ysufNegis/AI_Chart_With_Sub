use numpy::PyReadonlyArray1;
use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList};

/// Aggregate raw MT5 tick arrays into N-tick OHLCV bar dicts in a single zero-copy Rust pass.
#[pyfunction]
#[allow(clippy::too_many_arguments)]
fn aggregate_ticks_to_bars_rs<'py>(
    py: Python<'py>,
    time_msc: PyReadonlyArray1<'py, i64>,
    bid: PyReadonlyArray1<'py, f64>,
    ask: PyReadonlyArray1<'py, f64>,
    last: PyReadonlyArray1<'py, f64>,
    vol_real: PyReadonlyArray1<'py, f64>,
    vol_int: PyReadonlyArray1<'py, u64>,
    ticks_per_bar: usize,
    tz_offset_ms: i64,
    point: f64,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    max_bars: usize,
    seq_start: i64,
) -> PyResult<Bound<'py, PyList>> {
    let ts_slice = time_msc.as_slice()?;
    let bid_slice = bid.as_slice()?;
    let ask_slice = ask.as_slice()?;
    let last_slice = last.as_slice()?;
    let vreal_slice = vol_real.as_slice()?;
    let vint_slice = vol_int.as_slice()?;

    let n = ts_slice.len();
    if n == 0 || ticks_per_bar == 0 {
        return Ok(PyList::empty_bound(py));
    }

    // Collect valid filtered indices in a single cache-friendly pass
    let mut valid_idx: Vec<usize> = Vec::with_capacity(n.min(250_000));
    for i in 0..n {
        let utc_ms = ts_slice[i] - tz_offset_ms;
        if let Some(f) = from_ms {
            if utc_ms < f {
                continue;
            }
        }
        if let Some(t) = to_ms {
            if utc_ms >= t {
                continue;
            }
        }
        let p = if last_slice[i] > 0.0 {
            last_slice[i]
        } else if bid_slice[i] > 0.0 {
            bid_slice[i]
        } else {
            ask_slice[i]
        };
        if p > 0.0 {
            valid_idx.push(i);
        }
    }

    if valid_idx.is_empty() {
        return Ok(PyList::empty_bound(py));
    }

    let needed = max_bars.saturating_mul(ticks_per_bar);
    let slice_start = if needed > 0 && valid_idx.len() > needed {
        valid_idx.len() - needed
    } else {
        0
    };
    let tail = &valid_idx[slice_start..];
    let num_bars = (tail.len() + ticks_per_bar - 1) / ticks_per_bar;

    let out = PyList::empty_bound(py);
    let mut seq = seq_start;

    for b in 0..num_bars {
        let s = b * ticks_per_bar;
        let e = (s + ticks_per_bar).min(tail.len());
        let first_i = tail[s];
        let last_i = tail[e - 1];

        let price_at = |idx: usize| -> f64 {
            if last_slice[idx] > 0.0 {
                last_slice[idx]
            } else if bid_slice[idx] > 0.0 {
                bid_slice[idx]
            } else {
                ask_slice[idx]
            }
        };

        let open = price_at(first_i);
        let mut high = open;
        let mut low = open;
        let mut volume = 0.0_f64;

        for &idx in &tail[s..e] {
            let p = price_at(idx);
            if p > high {
                high = p;
            }
            if p < low {
                low = p;
            }
            let vr = vreal_slice[idx];
            if vr > 0.0 {
                volume += vr;
            } else {
                let vi = vint_slice[idx];
                volume += if vi > 0 { vi as f64 } else { 1.0 };
            }
        }

        let close = price_at(last_i);
        let a = ask_slice[last_i];
        let bi = bid_slice[last_i];
        let spread_pts: i64 = if point > 0.0 && a >= bi && (a > 0.0 || bi > 0.0) {
            ((a - bi) / point).round() as i64
        } else {
            0
        };

        let d = PyDict::new_bound(py);
        d.set_item("time", ts_slice[first_i] - tz_offset_ms)?;
        d.set_item("open", open)?;
        d.set_item("high", high)?;
        d.set_item("low", low)?;
        d.set_item("close", close)?;
        d.set_item("volume", volume)?;
        d.set_item("spread", spread_pts)?;
        d.set_item("seq", seq)?;
        out.append(d)?;
        seq += 1;
    }

    Ok(out)
}

/// Filter ticks in [from_ms, to_ms) and downsample preserving per-bucket high/low extrema.
#[pyfunction]
#[allow(clippy::too_many_arguments)]
fn filter_and_downsample_ticks_rs<'py>(
    py: Python<'py>,
    time_msc: PyReadonlyArray1<'py, i64>,
    bid: PyReadonlyArray1<'py, f64>,
    ask: PyReadonlyArray1<'py, f64>,
    last: PyReadonlyArray1<'py, f64>,
    vol_real: PyReadonlyArray1<'py, f64>,
    vol_int: PyReadonlyArray1<'py, u64>,
    flags: PyReadonlyArray1<'py, u32>,
    tz_offset_ms: i64,
    from_ms: i64,
    to_ms: i64,
    max_ticks: usize,
) -> PyResult<(Bound<'py, PyList>, usize)> {
    let ts_slice = time_msc.as_slice()?;
    let bid_slice = bid.as_slice()?;
    let ask_slice = ask.as_slice()?;
    let last_slice = last.as_slice()?;
    let vreal_slice = vol_real.as_slice()?;
    let vint_slice = vol_int.as_slice()?;
    let flags_slice = flags.as_slice()?;

    let n = ts_slice.len();
    let mut valid_idx: Vec<usize> = Vec::with_capacity(n.min(max_ticks * 2));
    for i in 0..n {
        let utc_ms = ts_slice[i] - tz_offset_ms;
        if utc_ms < from_ms || utc_ms >= to_ms {
            continue;
        }
        let p = if last_slice[i] > 0.0 {
            last_slice[i]
        } else if bid_slice[i] > 0.0 {
            bid_slice[i]
        } else {
            ask_slice[i]
        };
        if p > 0.0 {
            valid_idx.push(i);
        }
    }

    let total_raw = valid_idx.len();
    if total_raw == 0 {
        return Ok((PyList::empty_bound(py), 0));
    }

    let chosen: Vec<usize> = if total_raw <= max_ticks {
        valid_idx
    } else {
        let bucket_count = (max_ticks / 3).max(1);
        let step = total_raw as f64 / bucket_count as f64;
        let mut out_idx = Vec::with_capacity(max_ticks + 4);
        for b in 0..bucket_count {
            let start_i = (b as f64 * step) as usize;
            let end_i = (((b + 1) as f64 * step) as usize).min(total_raw);
            if start_i >= end_i {
                continue;
            }
            let seg = &valid_idx[start_i..end_i];
            let mut hi_j = 0usize;
            let mut lo_j = 0usize;
            let price_of = |idx: usize| -> f64 {
                if last_slice[idx] > 0.0 {
                    last_slice[idx]
                } else if bid_slice[idx] > 0.0 {
                    bid_slice[idx]
                } else {
                    ask_slice[idx]
                }
            };
            let mut hi_p = price_of(seg[0]);
            let mut lo_p = hi_p;
            for (j, &idx) in seg.iter().enumerate() {
                let p = price_of(idx);
                if p > hi_p {
                    hi_p = p;
                    hi_j = j;
                }
                if p < lo_p {
                    lo_p = p;
                    lo_j = j;
                }
            }
            let mut picks = [0usize, hi_j, lo_j, seg.len() - 1];
            picks.sort_unstable();
            let mut prev = usize::MAX;
            for &pk in &picks {
                if pk != prev {
                    out_idx.push(seg[pk]);
                    prev = pk;
                }
            }
        }
        out_idx
    };

    let out = PyList::empty_bound(py);
    for idx in chosen {
        let p = if last_slice[idx] > 0.0 {
            last_slice[idx]
        } else if bid_slice[idx] > 0.0 {
            bid_slice[idx]
        } else {
            ask_slice[idx]
        };
        let vol = if vreal_slice[idx] > 0.0 {
            vreal_slice[idx]
        } else if vint_slice[idx] > 0 {
            vint_slice[idx] as f64
        } else {
            1.0
        };
        let d = PyDict::new_bound(py);
        d.set_item("time_ms", ts_slice[idx] - tz_offset_ms)?;
        d.set_item("bid", bid_slice[idx])?;
        d.set_item("ask", ask_slice[idx])?;
        d.set_item("last", last_slice[idx])?;
        d.set_item("price", p)?;
        d.set_item("volume", vol)?;
        d.set_item("flags", flags_slice[idx])?;
        out.append(d)?;
    }

    Ok((out, total_raw))
}

#[pymodule]
fn negischart_tick_rs(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(aggregate_ticks_to_bars_rs, m)?)?;
    m.add_function(wrap_pyfunction!(filter_and_downsample_ticks_rs, m)?)?;
    Ok(())
}
