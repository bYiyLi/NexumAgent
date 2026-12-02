package com.nexum.mobile.testapp

import android.app.Activity
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** A local, deterministic screen for real ADB and Accessibility acceptance. */
class TestActivity : Activity() {
    private var count = 0
    private lateinit var counter: TextView
    private lateinit var input: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        count = savedInstanceState?.getInt("count") ?: 0

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(20))
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                view.setPadding(dp(20) + bars.left, dp(20) + bars.top,
                    dp(20) + bars.right, dp(20) + bars.bottom)
                insets
            }
        }
        root.addView(TextView(this).apply {
            text = getString(R.string.app_name)
            textSize = 24f
        })

        counter = TextView(this).apply {
            id = R.id.counter
            textSize = 22f
        }
        updateCounter()
        root.addView(counter)

        root.addView(Button(this).apply {
            id = R.id.increment
            text = getString(R.string.increment)
            setOnClickListener {
                count += 1
                updateCounter()
            }
        })
        root.addView(Button(this).apply {
            id = R.id.reset
            text = getString(R.string.reset)
            setOnClickListener {
                count = 0
                updateCounter()
            }
        })

        val echo = TextView(this).apply {
            id = R.id.echo
            textSize = 18f
            text = getString(R.string.echo, "")
        }
        input = EditText(this).apply {
            id = R.id.input
            hint = getString(R.string.input_hint)
            setSingleLine(true)
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                    echo.text = getString(R.string.echo, text?.toString() ?: "")
                }
                override fun afterTextChanged(text: Editable?) {}
            })
        }
        input.setText(savedInstanceState?.getString("text") ?: "")
        root.addView(input)
        root.addView(echo)

        val rows = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
        }
        for (row in 1..30) {
            rows.addView(TextView(this).apply {
                text = getString(R.string.row, row)
                textSize = 20f
                setPadding(0, dp(12), 0, dp(12))
            }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(64)))
        }
        rows.addView(TextView(this).apply {
            id = R.id.bottom_target
            text = getString(R.string.bottom_target)
            textSize = 22f
            setPadding(0, dp(12), 0, dp(12))
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(80)))
        root.addView(ScrollView(this).apply {
            id = R.id.scroll
            isFillViewport = true
            addView(rows)
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

        setContentView(root)
        root.requestApplyInsets()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putInt("count", count)
        outState.putString("text", input.text.toString())
        super.onSaveInstanceState(outState)
    }

    private fun updateCounter() {
        counter.text = getString(R.string.counter, count)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
