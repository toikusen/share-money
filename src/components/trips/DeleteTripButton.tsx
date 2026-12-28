'use client'

type DeleteTripButtonProps = {
  action: (formData: FormData) => void | Promise<void>
  label?: string
}

export function DeleteTripButton({ action, label = '刪除' }: DeleteTripButtonProps) {
  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (!confirm('確定要刪除這個帳本嗎？所有費用與分帳資料都會一併刪除。')) {
          event.preventDefault()
        }
      }}
    >
      <button type="submit" className="min-h-11 w-full rounded-xl px-3 text-base font-semibold text-owe transition-colors hover:bg-owe/5">
        {label}
      </button>
    </form>
  )
}
