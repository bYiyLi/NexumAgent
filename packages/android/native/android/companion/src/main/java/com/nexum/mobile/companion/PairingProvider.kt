package com.nexum.mobile.companion

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Binder
import android.os.Process

class PairingProvider : ContentProvider() {
    override fun onCreate() = true

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val caller = Binder.getCallingUid()
        if (caller != 2000 && caller != 0 && caller != Process.myUid()) {
            throw SecurityException("Only an authorized ADB shell may claim pairing credentials")
        }
        if (uri.authority != "com.nexum.mobile.companion.pairing" || uri.path != "/token" ||
            uri.query != null || projection != null || selection != null || selectionArgs != null || sortOrder != null) {
            throw IllegalArgumentException("Unsupported pairing query")
        }
        return MatrixCursor(arrayOf("token")).apply {
            addRow(arrayOf(CompanionRuntime.claimPairingToken()))
        }
    }

    override fun getType(uri: Uri) = "vnd.android.cursor.item/vnd.nexum.pairing"
    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = throw UnsupportedOperationException()
}
